"use client";

import { Aptos, AptosConfig, Network } from "@aptos-labs/ts-sdk";

const config = new AptosConfig({ network: Network.TESTNET });
const aptos = new Aptos(config);

const CONTRACT_ADDRESS = "0x33a9a693cb9ef6492ecfdde56b6503b03a2cc0bf9204c32b86747bb66ef07dbe";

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
  orderType: number;
  price: number;
  amount: number;
  filled: boolean;
  expiresAt: number;
}

export async function getTokenInfo(tokenAddress: string): Promise<TokenInfo | null> {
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

export async function getBondingCurveState(tokenAddress: string): Promise<BondingCurveState | null> {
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

export async function getChatMessage(tokenAddress: string, index: number): Promise<ChatMessage | null> {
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

export async function getAccountBalance(address: string): Promise<number> {
  try {
    const result = await aptos.getAccountCoinAmount({
      accountAddress: address,
      coinType: "0x1::aptos_coin::AptosCoin",
    });
    return result / 100_000_000;
  } catch (e) {
    console.error("getAccountBalance error:", e);
    return 0;
  }
}

export async function getAccountTokens(address: string): Promise<string[]> {
  try {
    const result = await aptos.getAccountCoinsData({ accountAddress: address });
    return result.map((t: any) => t.asset_type?.toString() || "");
  } catch (e) {
    console.error("getAccountTokens error:", e);
    return [];
  }
}

export async function getAccountTransactions(address: string, limit: number = 50): Promise<any[]> {
  try {
    const result = await aptos.getAccountTransactions({ accountAddress: address, options: { limit } });
    return result;
  } catch (e) {
    console.error("getAccountTransactions error:", e);
    return [];
  }
}

export function formatAddress(address: string): string {
  if (!address) return "";
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export function formatAPT(octas: number): string {
  return (octas / 100_000_000).toFixed(4);
}

export function formatTokens(amount: number): string {
  return (amount / 1_000_000).toFixed(2);
}

export function formatTime(timestamp: number): string {
  if (!timestamp) return "";
  return new Date(timestamp * 1000).toLocaleString();
}
