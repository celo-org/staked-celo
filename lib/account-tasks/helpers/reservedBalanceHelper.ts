import { BigNumber, Contract } from "ethers";
import { HardhatRuntimeEnvironment } from "hardhat/types";

// Account reserves balance for scheduled withdrawals from this version on.
const FIRST_VERSION_WITH_RESERVATION = [1, 2, 2, 0];

const RESERVATION_ABI = [
  "function getVersionNumber() view returns (uint256, uint256, uint256, uint256)",
  "function totalReservedBalance() view returns (uint256)",
  "function reservedBalanceForGroup(address group) view returns (uint256)",
];

const min = (a: BigNumber, b: BigNumber) => (a.lt(b) ? a : b);

function hasReservation(version: BigNumber[]): boolean {
  for (let i = 0; i < FIRST_VERSION_WITH_RESERVATION.length; i++) {
    if (!version[i].eq(FIRST_VERSION_WITH_RESERVATION[i])) {
      return version[i].gt(FIRST_VERSION_WITH_RESERVATION[i]);
    }
  }
  return true;
}

/**
 * Unlocked CELO of Account that `group` may vote or pay withdrawals with: the
 * balance minus what is reserved for withdrawals from other groups. Account
 * versions without reservation have no such getters and get the whole balance.
 */
export async function balanceAvailableForGroup(
  hre: HardhatRuntimeEnvironment,
  accountAddress: string,
  group: string
): Promise<BigNumber> {
  const account = new Contract(accountAddress, RESERVATION_ABI, hre.ethers.provider);
  const balance = await hre.ethers.provider.getBalance(accountAddress);
  if (!hasReservation(await account.getVersionNumber())) {
    return balance;
  }
  const reservedForOthers = (await account.totalReservedBalance()).sub(
    await account.reservedBalanceForGroup(group)
  );
  return balance.gt(reservedForOthers) ? balance.sub(reservedForOthers) : BigNumber.from(0);
}

/**
 * Scheduled votes of `group` after Account nets them against scheduled revokes.
 */
async function nettedScheduledVotes(account: Contract, group: string): Promise<BigNumber> {
  const toVote: BigNumber = await account.scheduledVotesForGroup(group);
  const toRevoke: BigNumber = await account.scheduledRevokeForGroup(group);
  return toVote.gt(toRevoke) ? toVote.sub(toRevoke) : BigNumber.from(0);
}

/**
 * The amount `Account.activateAndVote` will vote for `group`. It can be less
 * than the scheduled votes: nonvoting locked CELO is used first and the rest
 * is limited by the balance available to the group.
 */
export async function voteAmountForGroup(
  hre: HardhatRuntimeEnvironment,
  account: Contract,
  group: string
): Promise<BigNumber> {
  const toVote = await nettedScheduledVotes(account, group);
  const lockedGold = await hre.kit.contracts.getLockedGold();
  const nonvoting = BigNumber.from(
    (await lockedGold.getAccountNonvotingLockedGold(account.address)).toFixed()
  );
  const toLock = nonvoting.gte(toVote) ? BigNumber.from(0) : toVote.sub(nonvoting);
  const available = await balanceAvailableForGroup(hre, account.address, group);
  return toVote.sub(toLock.sub(min(available, toLock)));
}

/**
 * The part of a withdrawal of `amount` from `group` that `Account.withdraw`
 * pays from the balance. The rest is revoked from Election.
 */
export async function immediateWithdrawalAmount(
  hre: HardhatRuntimeEnvironment,
  account: Contract,
  group: string,
  amount: BigNumber
): Promise<BigNumber> {
  const available = await balanceAvailableForGroup(hre, account.address, group);
  return min(min(available, await nettedScheduledVotes(account, group)), amount);
}
