"use client";

import { Aptos, AptosConfig, Network, AccountAddress } from "@aptos-labs/ts-sdk";
import { useWallet } from "@aptos-labs/wallet-adapter-react";
import { useState, useCallback } from "react";

// ============================================================
// Constants
// ============================================================

const CONTRACT_ADDRESS =
  "0x33a9a693cb9ef6492ecfdde56b6503b03a2cc0bf9204c32b86747bb66ef07dbe";
const NETWORK = Network.TESTNET;
const OCTAS_PER_APT = 100_000_000;
const TOKEN_DECIMALS = 6;

// ============================================================
// SDK Instance
// ============================================================

const config = new AptosConfig({ network: NETWORK });
const aptos = new Aptos(config);

// ============================================================
// Types
// ============================================================

export interface TokenInfo {
  creator: string;
  name: string;
  symbol: string;
  emojiPair: string;
  description: string;
  createdAt: number;
  migrated: boolean;
  migrationThreshold: number;
  currentSupply: number;
  aptRaised: number;
}

export interface BondingCurveState {
  currentPrice: number;
  aptRaised: number;
  tokensSold: number;
  migrated: boolean;
}

export interface ChatMessage {
  sender: string;
  content: string;
  timestamp: number;
}

export interface Order {
  id: number;
  user: string;
  orderType: number; // 1 = buy, 2 = sell
  price: number;
  amount: number;
  filled: boolean;
  expiresAt: number;
}

export interface MigrationState {
  migrated: boolean;
  dexId: number;
  totalLpTokens: number;
  aptInPool: number;
  tokensInPool: number;
}

export interface CreateTokenParams {
  name: string;
  symbol: string;
  emojiPair: string;
  description: string;
  slope?: number;
  intercept?: number;
}

export interface TransactionResult {
  hash: string;
  success: boolean;
  error?: string;
}

// ============================================================
// Utility Functions
// ============================================================

function aptToOctas(apt: number): number {
  return Math.floor(apt * OCTAS_PER_APT);
}

function octasToApt(octas: number): number {
  return octas / OCTAS_PER_APT;
}

function tokenAmountToRaw(amount: number): number {
  return Math.floor(amount * Math.pow(10, TOKEN_DECIMALS));
}

function rawToTokenAmount(raw: number): number {
  return raw / Math.pow(10, TOKEN_DECIMALS);
}

export function formatAddress(address: string): string {
  if (!address) return "";
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export function formatAPT(octas: number): string {
  return (octas / OCTAS_PER_APT).toFixed(4);
}

export function formatTokens(amount: number): string {
  return (amount / Math.pow(10, TOKEN_DECIMALS)).toFixed(2);
}

export function formatTime(timestamp: number): string {
  if (!timestamp) return "";
  return new Date(timestamp * 1000).toLocaleString();
}

// ============================================================
// View Functions (Read-Only)
// ============================================================

/**
 * Get token information from the token_factory module.
 * Returns null if the token does not exist or on error.
 */
export async function getTokenInfo(
  tokenAddress: string
): Promise<TokenInfo | null> {
  try {
    const result = await aptos.view({
      payload: {
        function: `${CONTRACT_ADDRESS}::token_factory::get_token_info`,
        functionArguments: [tokenAddress],
      },
    });
    if (!result || result.length === 0) return null;
    const data = result as any[];
    return {
      creator: data[0]?.toString() || "",
      name: data[1]?.toString() || "",
      symbol: data[2]?.toString() || "",
      emojiPair: data[3]?.toString() || "",
      description: data[4]?.toString() || "",
      createdAt: Number(data[5]) || 0,
      migrated: Boolean(data[6]) || false,
      migrationThreshold: Number(data[7]) || 0,
      currentSupply: Number(data[8]) || 0,
      aptRaised: Number(data[9]) || 0,
    };
  } catch (e) {
    console.error("getTokenInfo error:", e);
    return null;
  }
}

/**
 * Get the current bonding curve state for a token.
 * Returns null if the curve does not exist or on error.
 */
export async function getBondingCurveState(
  tokenAddress: string
): Promise<BondingCurveState | null> {
  try {
    const result = await aptos.view({
      payload: {
        function: `${CONTRACT_ADDRESS}::token_factory::get_bonding_curve_state`,
        functionArguments: [tokenAddress],
      },
    });
    if (!result || result.length === 0) return null;
    const data = result as any[];
    return {
      currentPrice: Number(data[0]) || 0,
      aptRaised: Number(data[1]) || 0,
      tokensSold: Number(data[2]) || 0,
      migrated: Boolean(data[3]) || false,
    };
  } catch (e) {
    console.error("getBondingCurveState error:", e);
    return null;
  }
}

/**
 * Get the total number of tokens created.
 */
export async function getTokenCount(): Promise<number> {
  try {
    const result = await aptos.view({
      payload: {
        function: `${CONTRACT_ADDRESS}::token_factory::get_token_count`,
        functionArguments: [],
      },
    });
    return Number(result[0]) || 0;
  } catch (e) {
    console.error("getTokenCount error:", e);
    return 0;
  }
}

/**
 * Get a chat message by index from the onchain_chat module.
 * Returns null if the message does not exist or on error.
 */
export async function getChatMessage(
  tokenAddress: string,
  index: number
): Promise<ChatMessage | null> {
  try {
    const result = await aptos.view({
      payload: {
        function: `${CONTRACT_ADDRESS}::onchain_chat::get_message`,
        functionArguments: [tokenAddress, index.toString()],
      },
    });
    if (!result || result.length === 0) return null;
    const data = result as any[];
    return {
      sender: data[0]?.toString() || "",
      content: data[1]?.toString() || "",
      timestamp: Number(data[2]) || 0,
    };
  } catch (e) {
    console.error("getChatMessage error:", e);
    return null;
  }
}

/**
 * Get the total number of chat messages for a token.
 */
export async function getChatMessageCount(tokenAddress: string): Promise<number> {
  try {
    const result = await aptos.view({
      payload: {
        function: `${CONTRACT_ADDRESS}::onchain_chat::get_message_count`,
        functionArguments: [tokenAddress],
      },
    });
    return Number(result[0]) || 0;
  } catch (e) {
    console.error("getChatMessageCount error:", e);
    return 0;
  }
}

/**
 * Get an order by ID from the limit_orders module.
 * Returns null if the order does not exist or on error.
 */
export async function getOrder(orderId: number): Promise<Order | null> {
  try {
    const result = await aptos.view({
      payload: {
        function: `${CONTRACT_ADDRESS}::limit_orders::get_order`,
        functionArguments: [orderId.toString()],
      },
    });
    if (!result || result.length === 0) return null;
    const data = result as any[];
    return {
      id: Number(data[0]) || 0,
      user: data[1]?.toString() || "",
      orderType: Number(data[2]) || 0,
      price: Number(data[3]) || 0,
      amount: Number(data[4]) || 0,
      filled: Boolean(data[5]) || false,
      expiresAt: Number(data[6]) || 0,
    };
  } catch (e) {
    console.error("getOrder error:", e);
    return null;
  }
}

/**
 * Get the total number of orders.
 */
export async function getOrderCount(): Promise<number> {
  try {
    const result = await aptos.view({
      payload: {
        function: `${CONTRACT_ADDRESS}::limit_orders::get_order_count`,
        functionArguments: [],
      },
    });
    return Number(result[0]) || 0;
  } catch (e) {
    console.error("getOrderCount error:", e);
    return 0;
  }
}

/**
 * Get the migration state for a token from the dex_migration module.
 * Returns null if the token has not been migrated or on error.
 */
export async function getMigrationState(
  tokenAddress: string
): Promise<MigrationState | null> {
  try {
    const result = await aptos.view({
      payload: {
        function: `${CONTRACT_ADDRESS}::dex_migration::get_migration_state`,
        functionArguments: [tokenAddress],
      },
    });
    if (!result || result.length === 0) return null;
    const data = result as any[];
    return {
      migrated: Boolean(data[0]) || false,
      dexId: Number(data[1]) || 0,
      totalLpTokens: Number(data[2]) || 0,
      aptInPool: Number(data[3]) || 0,
      tokensInPool: Number(data[4]) || 0,
    };
  } catch (e) {
    console.error("getMigrationState error:", e);
    return null;
  }
}

/**
 * Get the pending fees for a token from the lp_rewards module.
 */
export async function getPendingFees(tokenAddress: string): Promise<number> {
  try {
    const result = await aptos.view({
      payload: {
        function: `${CONTRACT_ADDRESS}::lp_rewards::get_pending_fees`,
        functionArguments: [tokenAddress],
      },
    });
    return Number(result[0]) || 0;
  } catch (e) {
    console.error("getPendingFees error:", e);
    return 0;
  }
}

/**
 * Get the pending reward for a user from the lp_rewards module.
 */
export async function getUserPendingReward(
  userAddress: string,
  tokenAddress: string
): Promise<number> {
  try {
    const result = await aptos.view({
      payload: {
        function: `${CONTRACT_ADDRESS}::lp_rewards::get_user_pending_reward`,
        functionArguments: [userAddress, tokenAddress],
      },
    });
    return Number(result[0]) || 0;
  } catch (e) {
    console.error("getUserPendingReward error:", e);
    return 0;
  }
}

/**
 * Get the account balance in APT.
 */
export async function getAccountBalance(address: string): Promise<number> {
  try {
    const result = await aptos.getAccountCoinAmount({
      accountAddress: address,
      coinType: "0x1::aptos_coin::AptosCoin",
    });
    return result / OCTAS_PER_APT;
  } catch (e) {
    console.error("getAccountBalance error:", e);
    return 0;
  }
}

/**
 * Get the account's token addresses.
 */
export async function getAccountTokens(address: string): Promise<string[]> {
  try {
    const result = await aptos.getAccountCoinsData({ accountAddress: address });
    return result.map((t: any) => t.asset_type?.toString() || "");
  } catch (e) {
    console.error("getAccountTokens error:", e);
    return [];
  }
}

/**
 * Get the account's recent transactions.
 */
export async function getAccountTransactions(
  address: string,
  limit: number = 50
): Promise<any[]> {
  try {
    const result = await aptos.getAccountTransactions({
      accountAddress: address,
      options: { limit },
    });
    return result;
  } catch (e) {
    console.error("getAccountTransactions error:", e);
    return [];
  }
}

// ============================================================
// Entry Function Helpers
// ============================================================

/**
 * Build a transaction payload for creating a token.
 * This is a helper for use with signAndSubmitTransaction.
 */
export function buildCreateTokenPayload(params: CreateTokenParams) {
  const slope = params.slope ?? 100;
  const intercept = params.intercept ?? 1000;
  return {
    function: `${CONTRACT_ADDRESS}::token_factory::create_token`,
    functionArguments: [
      params.name,
      params.symbol,
      params.emojiPair,
      params.description,
      slope.toString(),
      intercept.toString(),
    ],
  };
}

/**
 * Build a transaction payload for buying tokens.
 */
export function buildBuyTokensPayload(tokenAddress: string, aptAmount: number) {
  const octas = aptToOctas(aptAmount);
  return {
    function: `${CONTRACT_ADDRESS}::token_factory::buy_tokens`,
    functionArguments: [tokenAddress, octas.toString()],
  };
}

/**
 * Build a transaction payload for selling tokens.
 */
export function buildSellTokensPayload(
  tokenAddress: string,
  tokenAmount: number
) {
  const rawAmount = tokenAmountToRaw(tokenAmount);
  return {
    function: `${CONTRACT_ADDRESS}::token_factory::sell_tokens`,
    functionArguments: [tokenAddress, rawAmount.toString()],
  };
}

/**
 * Build a transaction payload for sending a chat message.
 */
export function buildSendMessagePayload(tokenAddress: string, message: string) {
  return {
    function: `${CONTRACT_ADDRESS}::onchain_chat::send_message`,
    functionArguments: [tokenAddress, message],
  };
}

/**
 * Build a transaction payload for placing a buy order.
 */
export function buildPlaceBuyOrderPayload(
  tokenAddress: string,
  price: number,
  amount: number,
  aptAmount: number
) {
  const priceOctas = aptToOctas(price);
  const aptOctas = aptToOctas(aptAmount);
  const rawAmount = tokenAmountToRaw(amount);
  return {
    function: `${CONTRACT_ADDRESS}::limit_orders::place_buy_order`,
    functionArguments: [
      tokenAddress,
      priceOctas.toString(),
      rawAmount.toString(),
      aptOctas.toString(),
    ],
  };
}

/**
 * Build a transaction payload for placing a sell order.
 */
export function buildPlaceSellOrderPayload(
  tokenAddress: string,
  price: number,
  amount: number
) {
  const priceOctas = aptToOctas(price);
  const rawAmount = tokenAmountToRaw(amount);
  return {
    function: `${CONTRACT_ADDRESS}::limit_orders::place_sell_order`,
    functionArguments: [tokenAddress, priceOctas.toString(), rawAmount.toString()],
  };
}

/**
 * Build a transaction payload for cancelling an order.
 */
export function buildCancelOrderPayload(orderId: number) {
  return {
    function: `${CONTRACT_ADDRESS}::limit_orders::cancel_order`,
    functionArguments: [orderId.toString()],
  };
}

/**
 * Build a transaction payload for adding liquidity.
 */
export function buildAddLiquidityPayload(
  tokenAddress: string,
  aptAmount: number,
  tokenAmount: number
) {
  const aptOctas = aptToOctas(aptAmount);
  const rawAmount = tokenAmountToRaw(tokenAmount);
  return {
    function: `${CONTRACT_ADDRESS}::dex_migration::add_liquidity`,
    functionArguments: [tokenAddress, aptOctas.toString(), rawAmount.toString()],
  };
}

/**
 * Build a transaction payload for claiming rewards.
 */
export function buildClaimRewardsPayload(tokenAddress: string) {
  return {
    function: `${CONTRACT_ADDRESS}::lp_rewards::claim_rewards`,
    functionArguments: [tokenAddress],
  };
}

// ============================================================
// React Hook
// ============================================================

/**
 * React hook that provides all contract functions with wallet integration.
 * Entry functions use signAndSubmitTransaction from the wallet adapter.
 * View functions are available as standalone exports above.
 */
export function useContract() {
  const { connected, account, signAndSubmitTransaction } = useWallet();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const executeTransaction = useCallback(
    async (payload: { function: string; functionArguments: any[] }) => {
      if (!connected || !account) {
        throw new Error("Wallet not connected");
      }
      setIsLoading(true);
      setError(null);
      try {
        const response = await signAndSubmitTransaction({
          sender: account.address,
          data: payload as any,
        });
        await aptos.waitForTransaction({ transactionHash: response.hash });
        return {
          hash: response.hash,
          success: true,
        };
      } catch (e: any) {
        const errorMsg = e?.message || "Transaction failed";
        setError(errorMsg);
        return {
          hash: "",
          success: false,
          error: errorMsg,
        };
      } finally {
        setIsLoading(false);
      }
    },
    [connected, account, signAndSubmitTransaction]
  );

  const createToken = useCallback(
    async (params: CreateTokenParams) => {
      return executeTransaction(buildCreateTokenPayload(params));
    },
    [executeTransaction]
  );

  const buyTokens = useCallback(
    async (tokenAddress: string, aptAmount: number) => {
      return executeTransaction(buildBuyTokensPayload(tokenAddress, aptAmount));
    },
    [executeTransaction]
  );

  const sellTokens = useCallback(
    async (tokenAddress: string, tokenAmount: number) => {
      return executeTransaction(
        buildSellTokensPayload(tokenAddress, tokenAmount)
      );
    },
    [executeTransaction]
  );

  const sendMessage = useCallback(
    async (tokenAddress: string, message: string) => {
      return executeTransaction(buildSendMessagePayload(tokenAddress, message));
    },
    [executeTransaction]
  );

  const placeBuyOrder = useCallback(
    async (
      tokenAddress: string,
      price: number,
      amount: number,
      aptAmount: number
    ) => {
      return executeTransaction(
        buildPlaceBuyOrderPayload(tokenAddress, price, amount, aptAmount)
      );
    },
    [executeTransaction]
  );

  const placeSellOrder = useCallback(
    async (tokenAddress: string, price: number, amount: number) => {
      return executeTransaction(
        buildPlaceSellOrderPayload(tokenAddress, price, amount)
      );
    },
    [executeTransaction]
  );

  const cancelOrder = useCallback(
    async (orderId: number) => {
      return executeTransaction(buildCancelOrderPayload(orderId));
    },
    [executeTransaction]
  );

  const addLiquidity = useCallback(
    async (tokenAddress: string, aptAmount: number, tokenAmount: number) => {
      return executeTransaction(
        buildAddLiquidityPayload(tokenAddress, aptAmount, tokenAmount)
      );
    },
    [executeTransaction]
  );

  const claimRewards = useCallback(
    async (tokenAddress: string) => {
      return executeTransaction(buildClaimRewardsPayload(tokenAddress));
    },
    [executeTransaction]
  );

  return {
    // State
    isLoading,
    error,
    isConnected: connected,
    accountAddress: account?.address?.toString(),

    // Entry functions
    createToken,
    buyTokens,
    sellTokens,
    sendMessage,
    placeBuyOrder,
    placeSellOrder,
    cancelOrder,
    addLiquidity,
    claimRewards,
  };
}
