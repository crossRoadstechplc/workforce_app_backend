import argon2 from "argon2";
import { env } from "../../config/env.js";
import { decryptText, encryptText } from "../../shared/crypto.js";
import type { VaultScope } from "./vault-token.js";

const pinByScope: Record<VaultScope, string> = {
  credentials: env.VAULT_CREDENTIALS_PIN,
  subscriptions: env.VAULT_SUBSCRIPTION_PIN,
  reveal: env.VAULT_REVEAL_PIN
};

const hashCache: Partial<Record<VaultScope, string>> = {};

async function hashFor(scope: VaultScope) {
  if (!hashCache[scope]) {
    hashCache[scope] = await argon2.hash(pinByScope[scope], { type: argon2.argon2id });
  }
  return hashCache[scope]!;
}

export async function verifyVaultPin(scope: VaultScope, pin: string) {
  const hash = await hashFor(scope);
  return argon2.verify(hash, pin);
}

export function encryptSecret(plain: string) {
  return encryptText(plain);
}

export function decryptSecret(payload: string) {
  return decryptText(payload);
}

export function maskSecret(plain: string) {
  if (!plain) return { secretMasked: "••••", hasSecret: false };
  const hint = plain.length >= 2 ? plain.slice(-2) : plain;
  return { secretMasked: `••••${hint}`, hasSecret: true };
}
