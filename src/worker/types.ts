import type { WorkersAiBinding } from "../providers/workers-ai";

export interface TradeBotEnv {
  readonly FUND: DurableObjectNamespace;
  readonly AI: WorkersAiBinding;
  readonly PUBLIC_ORIGIN: string;
  readonly WORKER_ORIGIN?: string;
  readonly EXPECTED_WORKER_NAME: "tradebot";
  readonly DEPLOYMENT_STATE: "NOT_STARTED";
  readonly PUBLICATION_DEFAULT: "disabled";
  readonly BUILD_ID?: string;
  readonly OWNER_EMAIL?: string;
  readonly ACCESS_AUD?: string;
  readonly ACCESS_ISSUER?: string;
  readonly ALPACA_PAPER_KEY_ID?: string;
  readonly ALPACA_PAPER_SECRET_KEY?: string;
  readonly OPENAI_API_KEY?: string;
}

export interface OwnerIdentity {
  readonly email: string;
  readonly subject: string;
  readonly expiresAt: number;
}

export type FundStatus =
  | "NOT_STARTED"
  | "STARTING"
  | "RUNNING"
  | "PAUSING"
  | "PAUSED"
  | "SETUP_HOLD"
  | "STOPPED"
  | "DISSOLVED";
