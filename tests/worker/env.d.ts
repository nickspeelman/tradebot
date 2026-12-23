import type { TradeBotEnv } from "../../src/worker/types";

declare global {
  namespace Cloudflare {
    interface Env extends TradeBotEnv {}
    interface GlobalProps {
      mainModule: typeof import("../../src/worker/index");
      durableNamespaces: "FundCoordinator";
    }
  }
}

export {};
