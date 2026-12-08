// Upgrade from Account 1.2.1 (no balance reservation) to the current Account.
// Withdrawals booked before the upgrade have no reservation; they must stay
// intact and payable, and bookings made after the upgrade must reserve.

import { ElectionWrapper } from "@celo/contractkit/lib/wrappers/Election";
import { SignerWithAddress } from "@nomiclabs/hardhat-ethers/signers";
import { default as BigNumberJs } from "bignumber.js";
import { expect } from "chai";
import { parseUnits } from "ethers/lib/utils";
import hre from "hardhat";
import { balanceAvailableForGroup } from "../lib/account-tasks/helpers/reservedBalanceHelper";
import { Account } from "../typechain-types/Account";
import {
  ADDRESS_ZERO,
  mineToNextEpoch,
  randomSigner,
  resetNetwork,
  withdrawWithHints,
} from "./utils";
import { registerValidatorAndAddToGroupMembers, registerValidatorGroup } from "./utils-validators";

after(() => {
  hre.kit.stop();
});

describe("Account - upgrade to balance reservation", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let snapshotId: any;
  let election: ElectionWrapper;
  let account: Account;
  let owner: SignerWithAddress;
  let manager: SignerWithAddress;
  let votesBeneficiary: SignerWithAddress;
  let balanceBeneficiary: SignerWithAddress;
  let groupAddresses: string[];

  const hundred = parseUnits("100");
  const sixty = parseUnits("60");
  const fifty = parseUnits("50");

  async function vote(group: string, amount: string) {
    const { lesser, greater } = await election.findLesserAndGreaterAfterVote(
      group,
      new BigNumberJs(amount)
    );
    await account.connect(manager).activateAndVote(group, lesser, greater);
  }

  async function upgrade() {
    const implementation = await (await hre.ethers.getContractFactory("Account")).deploy();
    await account.connect(owner).upgradeTo(implementation.address);
  }

  before(async () => {
    await resetNetwork();
    [manager] = await randomSigner(parseUnits("1000000"));
    [owner] = await randomSigner(parseUnits("100"));
    [votesBeneficiary] = await randomSigner(parseUnits("100"));
    [balanceBeneficiary] = await randomSigner(parseUnits("100"));

    groupAddresses = [];
    for (let i = 0; i < 2; i++) {
      const [group] = await randomSigner(parseUnits("11000"));
      groupAddresses.push(group.address);
      const [validator, validatorWallet] = await randomSigner(parseUnits("11000"));
      await registerValidatorGroup(group);
      await registerValidatorAndAddToGroupMembers(group, validator, validatorWallet);
    }
    election = await hre.kit.contracts.getElection();
  });

  beforeEach(async () => {
    snapshotId = await hre.ethers.provider.send("evm_snapshot", []);

    const oldImplementation = await (
      await hre.ethers.getContractFactory("MockAccountPreReservation")
    ).deploy();
    const proxy = await (
      await hre.ethers.getContractFactory("ERC1967Proxy")
    ).deploy(
      oldImplementation.address,
      oldImplementation.interface.encodeFunctionData("initialize", [
        ADDRESS_ZERO,
        manager.address,
        owner.address,
      ])
    );
    account = (await hre.ethers.getContractAt("Account", proxy.address)) as Account;
    await account.connect(owner).setPauser();

    // groups[0]: 100 active votes, withdrawal of 60 paid by revoking.
    // groups[1]: 50 balance-backed toVote, withdrawal of 50 paid from balance.
    const [votesGroup, balanceGroup] = groupAddresses;
    await account.connect(manager).scheduleVotes([votesGroup], [hundred], { value: hundred });
    await vote(votesGroup, hundred.toString());
    await mineToNextEpoch(hre.web3);
    await vote(votesGroup, "0");
    await account.connect(manager).scheduleVotes([balanceGroup], [fifty], { value: fifty });
    await account
      .connect(manager)
      .scheduleWithdrawals(votesBeneficiary.address, [votesGroup], [sixty]);
    await account
      .connect(manager)
      .scheduleWithdrawals(balanceBeneficiary.address, [balanceGroup], [fifty]);
  });

  afterEach(async () => {
    await hre.ethers.provider.send("evm_revert", [snapshotId]);
  });

  it("starts from the version without reservation", async () => {
    expect((await account.getVersionNumber()).map((n) => n.toNumber())).to.deep.equal([1, 2, 1, 0]);
  });

  it("gives the tasks the whole balance on the version without reservation", async () => {
    expect(await balanceAvailableForGroup(hre, account.address, groupAddresses[0])).to.equal(
      await hre.ethers.provider.getBalance(account.address)
    );
  });

  it("reports the new version after the upgrade", async () => {
    await upgrade();
    expect((await account.getVersionNumber()).map((n) => n.toNumber())).to.deep.equal([1, 2, 2, 0]);
  });

  it("keeps the existing storage", async () => {
    const [votesGroup, balanceGroup] = groupAddresses;
    await upgrade();

    expect(await account.owner()).to.equal(owner.address);
    expect(await account.manager()).to.equal(manager.address);
    expect(await account.totalScheduledWithdrawals()).to.equal(sixty.add(fifty));
    expect(await account.scheduledWithdrawalsForGroup(votesGroup)).to.equal(sixty);
    expect(await account.scheduledWithdrawalsForGroup(balanceGroup)).to.equal(fifty);
    expect(
      await account.scheduledWithdrawalsForGroupAndBeneficiary(votesGroup, votesBeneficiary.address)
    ).to.equal(sixty);
    expect(
      await account.scheduledWithdrawalsForGroupAndBeneficiary(
        balanceGroup,
        balanceBeneficiary.address
      )
    ).to.equal(fifty);
    expect(await account.scheduledVotesForGroup(balanceGroup)).to.equal(fifty);
    expect(await account.votesForGroup(votesGroup)).to.equal(hundred);
  });

  it("reads the new variables as zero", async () => {
    await upgrade();

    expect(await account.totalReservedBalance()).to.equal(0);
    expect(await account.reservedBalanceForGroup(groupAddresses[0])).to.equal(0);
    expect(await account.reservedBalanceForGroup(groupAddresses[1])).to.equal(0);
  });

  it("pays the withdrawals booked before the upgrade", async () => {
    const [votesGroup, balanceGroup] = groupAddresses;
    await upgrade();
    const before = await hre.ethers.provider.getBalance(balanceBeneficiary.address);

    await withdrawWithHints(
      account,
      election,
      balanceBeneficiary.address,
      balanceGroup,
      hre.ethers.constants.Zero
    );
    await withdrawWithHints(account, election, votesBeneficiary.address, votesGroup, sixty);

    expect(await hre.ethers.provider.getBalance(balanceBeneficiary.address)).to.equal(
      before.add(fifty)
    );
    const [values] = await account.getPendingWithdrawals(votesBeneficiary.address);
    expect(values).to.deep.equal([sixty]);
    expect(await account.totalScheduledWithdrawals()).to.equal(0);
    expect(await account.totalReservedBalance()).to.equal(0);
  });

  it("reserves balance for the earlier withdrawals of a group too", async () => {
    const balanceGroup = groupAddresses[1];
    await upgrade();
    await account.connect(manager).scheduleVotes([balanceGroup], [fifty], { value: fifty });

    // The withdrawal booked before the upgrade is paid from the same balance,
    // so reserving only the new 50 would leave one of the two unpaid.
    await account
      .connect(manager)
      .scheduleWithdrawals(votesBeneficiary.address, [balanceGroup], [fifty]);

    expect(await account.reservedBalanceForGroup(balanceGroup)).to.equal(parseUnits("100"));
    expect(await account.totalReservedBalance()).to.equal(parseUnits("100"));
  });
});
