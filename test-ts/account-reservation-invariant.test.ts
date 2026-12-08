// Seeded random sequence of Account operations over three groups. After every
// step the balance reservation must stay consistent, and at the end every
// withdrawal booked during the run must still be payable.

import { ElectionWrapper } from "@celo/contractkit/lib/wrappers/Election";
import { LockedGoldWrapper } from "@celo/contractkit/lib/wrappers/LockedGold";
import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";
import { default as BigNumberJs } from "bignumber.js";
import { expect } from "chai";
import { BigNumber } from "ethers";
import { formatEther, parseUnits } from "ethers/lib/utils";
import hre from "hardhat";
import { Account } from "../typechain-types/Account";
import {
  ADDRESS_ZERO,
  mineToNextEpoch,
  randomSigner,
  resetNetwork,
  withdrawWithHints,
} from "./utils";
import { registerValidatorAndAddToGroupMembers, registerValidatorGroup } from "./utils-validators";

const SEED = 20261208;
const STEPS = 300;

after(() => {
  hre.kit.stop();
});

// mulberry32: small deterministic PRNG, enough for picking operations.
function prng(seed: number) {
  let a = seed;
  return (max: number) => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * max;
  };
}

const min = (...values: BigNumber[]) => values.reduce((a, b) => (a.lt(b) ? a : b));

describe("Account - balance reservation invariants", () => {
  let election: ElectionWrapper;
  let lockedGold: LockedGoldWrapper;
  let account: Account;
  let manager: SignerWithAddress;
  let beneficiaries: string[];
  let groups: string[];

  before(async () => {
    await resetNetwork();
    [manager] = await randomSigner(parseUnits("1000000"));
    beneficiaries = [];
    for (let i = 0; i < 3; i++) {
      beneficiaries.push((await randomSigner(parseUnits("1")))[0].address);
    }
    groups = [];
    for (let i = 0; i < 3; i++) {
      const [group] = await randomSigner(parseUnits("11000"));
      groups.push(group.address);
      const [validator, validatorWallet] = await randomSigner(parseUnits("11000"));
      await registerValidatorGroup(group);
      await registerValidatorAndAddToGroupMembers(group, validator, validatorWallet);
    }

    await hre.deployments.fixture("TestAccount");
    const owner = await hre.ethers.getNamedSigner("owner");
    account = await hre.ethers.getContract("Account");
    await account.connect(owner).setManager(manager.address);
    await account.connect(owner).setPauser();
    election = await hre.kit.contracts.getElection();
    lockedGold = await hre.kit.contracts.getLockedGold();
  });

  async function balanceAvailableFor(group: string) {
    const balance = await hre.ethers.provider.getBalance(account.address);
    const reservedForOthers = (await account.totalReservedBalance()).sub(
      await account.reservedBalanceForGroup(group)
    );
    return balance.gt(reservedForOthers) ? balance.sub(reservedForOthers) : BigNumber.from(0);
  }

  // Election hints for removing `amount` votes, pending first as Account does.
  async function revokeHints(group: string, amount: BigNumber) {
    const total = new BigNumberJs(amount.toString());
    const { pending } = await election.getVotesForGroupByAccount(account.address, group);
    const afterPending = await election.findLesserAndGreaterAfterVote(
      group,
      BigNumberJs.min(pending, total).negated()
    );
    const afterActive = await election.findLesserAndGreaterAfterVote(group, total.negated());
    const voted = await election.getGroupsVotedForByAccount(account.address);
    const index = Math.max(
      voted.findIndex((g) => g.toLowerCase() === group.toLowerCase()),
      0
    );
    return [
      afterPending.lesser,
      afterPending.greater,
      afterActive.lesser,
      afterActive.greater,
      index,
    ] as const;
  }

  // Same arithmetic as Account.activateAndVote, to pass the right hints.
  async function activateAndVote(group: string) {
    const toVote = await account.scheduledVotesForGroup(group);
    const nonvoting = BigNumber.from(
      (await lockedGold.getAccountNonvotingLockedGold(account.address)).toFixed()
    );
    const toLock = nonvoting.gte(toVote) ? BigNumber.from(0) : toVote.sub(nonvoting);
    const lockable = min(await balanceAvailableFor(group), toLock);
    const voteAmount = toVote.sub(toLock.sub(lockable));
    const { lesser, greater } = await election.findLesserAndGreaterAfterVote(
      group,
      new BigNumberJs(voteAmount.toString())
    );
    return account.activateAndVote(group, lesser, greater);
  }

  async function revokeVotes(group: string) {
    const amount = min(
      await account.scheduledRevokeForGroup(group),
      await account.votesForGroup(group)
    );
    if (amount.isZero())
      return account.revokeVotes(group, ADDRESS_ZERO, ADDRESS_ZERO, ADDRESS_ZERO, ADDRESS_ZERO, 0);
    return account.revokeVotes(group, ...(await revokeHints(group, amount)));
  }

  async function withdraw(beneficiary: string, group: string) {
    const amount = await account.scheduledWithdrawalsForGroupAndBeneficiary(group, beneficiary);
    const immediate = min(
      await balanceAvailableFor(group),
      await account.scheduledVotesForGroup(group),
      amount
    );
    return withdrawWithHints(account, election, beneficiary, group, amount.sub(immediate));
  }

  async function snapshot() {
    const balance = await hre.ethers.provider.getBalance(account.address);
    const total = await account.totalReservedBalance();
    const perGroup = await Promise.all(
      groups.map(async (g) => ({
        reserved: await account.reservedBalanceForGroup(g),
        toWithdraw: await account.scheduledWithdrawalsForGroup(g),
        toVote: await account.scheduledVotesForGroup(g),
        toRevoke: await account.scheduledRevokeForGroup(g),
        votes: await account.votesForGroup(g),
      }))
    );
    return { balance, total, perGroup };
  }

  function describeState(state: Awaited<ReturnType<typeof snapshot>>) {
    const rows = state.perGroup.map(
      (g, i) =>
        `g${i} reserved=${formatEther(g.reserved)} toWithdraw=${formatEther(
          g.toWithdraw
        )} toVote=${formatEther(g.toVote)} toRevoke=${formatEther(g.toRevoke)} votes=${formatEther(
          g.votes
        )}`
    );
    return [
      `balance=${formatEther(state.balance)} totalReserved=${formatEther(state.total)}`,
      ...rows,
    ].join("\n  ");
  }

  async function checkInvariants(log: string[]) {
    const state = await snapshot();
    const context = () => `\nsteps:\n  ${log.join("\n  ")}\nstate:\n  ${describeState(state)}`;
    const sum = state.perGroup.reduce((s, g) => s.add(g.reserved), BigNumber.from(0));
    expect(state.total).to.equal(sum, `totalReservedBalance != sum of groups${context()}`);
    expect(state.total.lte(state.balance)).to.equal(
      true,
      `totalReservedBalance > balance${context()}`
    );
    state.perGroup.forEach((g, i) => {
      expect(g.reserved.lte(min(g.toWithdraw, g.toVote))).to.equal(
        true,
        `g${i} reserved > min(toWithdraw, toVote)${context()}`
      );
    });
  }

  it("keeps the reservation consistent and every booked withdrawal payable", async function () {
    this.timeout(0);
    const random = prng(SEED);
    const pick = <T>(items: T[]) => items[Math.floor(random(items.length))];
    const celo = () => parseUnits(String(1 + Math.floor(random(100)))).add(Math.floor(random(1e6)));
    const part = (amount: BigNumber, maxPercent: number) =>
      amount.mul(1 + Math.floor(random(maxPercent))).div(100);
    const booked = new Set<string>();
    const log: string[] = [];
    const stats: Record<string, { ok: number; reverted: number }> = {};

    for (let step = 0; step < STEPS; step++) {
      const roll = random(100);
      let label = "";
      let action: () => Promise<unknown>;
      let onSuccess: (() => unknown) | undefined;

      if (roll < 20) {
        const g = pick(groups);
        const amount = celo();
        label = `scheduleVotes g${groups.indexOf(g)} ${formatEther(amount)}`;
        action = () => account.connect(manager).scheduleVotes([g], [amount], { value: amount });
      } else if (roll < 32) {
        const from = pick(groups);
        const to = pick(groups.filter((g) => g !== from));
        const amount = part(await account.getCeloForGroup(from), 100);
        label = `scheduleTransfer g${groups.indexOf(from)}->g${groups.indexOf(to)} ${formatEther(
          amount
        )}`;
        action = () => account.connect(manager).scheduleTransfer([from], [amount], [to], [amount]);
      } else if (roll < 57) {
        const beneficiary = pick(beneficiaries);
        const chosen = random(3) < 1 ? [pick(groups), pick(groups)] : [pick(groups)];
        const amounts = await Promise.all(
          chosen.map(async (g) => {
            const realisable = await account.getRealisableCeloForGroup(g);
            return realisable.isZero() ? parseUnits("1") : part(realisable, 120);
          })
        );
        label = `scheduleWithdrawals b${beneficiaries.indexOf(beneficiary)} ${chosen
          .map((g, i) => `g${groups.indexOf(g)}:${formatEther(amounts[i])}`)
          .join(",")}`;
        action = () => account.connect(manager).scheduleWithdrawals(beneficiary, chosen, amounts);
        onSuccess = () => chosen.forEach((g) => booked.add(`${beneficiary}|${g}`));
      } else if (roll < 75) {
        const pins = [...booked];
        if (pins.length === 0) continue;
        const [beneficiary, g] = pick(pins).split("|");
        label = `withdraw b${beneficiaries.indexOf(beneficiary)} g${groups.indexOf(g)}`;
        action = () => withdraw(beneficiary, g);
        onSuccess = () => booked.delete(`${beneficiary}|${g}`);
      } else if (roll < 88) {
        const g = pick(groups);
        label = `activateAndVote g${groups.indexOf(g)}`;
        action = () => activateAndVote(g);
      } else if (roll < 97) {
        const g = pick(groups);
        label = `revokeVotes g${groups.indexOf(g)}`;
        action = () => revokeVotes(g);
      } else {
        label = "mineToNextEpoch";
        action = () => mineToNextEpoch(hre.web3);
      }

      const kind = label.split(" ")[0];
      stats[kind] = stats[kind] ?? { ok: 0, reverted: 0 };
      try {
        await action();
        stats[kind].ok++;
        onSuccess?.();
        log.push(`${step}: ${label}`);
      } catch (error) {
        stats[kind].reverted++;
        const reason = (error as Error).message.match(/reverted with [^\n]*/)?.[0] ?? "";
        // A booked withdrawal that cannot be paid is the failure being searched for.
        expect(kind === "withdraw" && reason.includes("InsufficientRevokableVotes")).to.equal(
          false,
          `withdraw could not be paid at step ${step}: ${reason}\nsteps:\n  ${log.join("\n  ")}`
        );
        log.push(`${step}: ${label} -> reverted ${reason}`);
      }
      await checkInvariants(log);
    }

    // Execute queued revokes first, then every withdrawal still booked.
    for (const g of groups) {
      await revokeVotes(g);
      log.push(`final: revokeVotes g${groups.indexOf(g)}`);
      await checkInvariants(log);
    }
    for (const pin of booked) {
      const [beneficiary, g] = pin.split("|");
      const label = `final: withdraw b${beneficiaries.indexOf(beneficiary)} g${groups.indexOf(g)}`;
      try {
        await withdraw(beneficiary, g);
      } catch (error) {
        throw new Error(
          `${label} failed: ${(error as Error).message.split("\n")[0]}\nsteps:\n  ${log.join(
            "\n  "
          )}\nstate:\n  ${describeState(await snapshot())}`
        );
      }
      log.push(label);
      await checkInvariants(log);
    }

    expect(await account.totalScheduledWithdrawals()).to.equal(0);
    expect(await account.totalReservedBalance()).to.equal(0);
    // eslint-disable-next-line no-console
    console.log("operations (ok / reverted):", JSON.stringify(stats));
  });
});
