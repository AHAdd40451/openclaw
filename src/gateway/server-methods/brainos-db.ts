// brainOS fork (multi-tenant Phase 6.6): brainOS's product data lives in OpenClaw (src/brainos/docdb*.ts).
// Admin-only: the brainOS front end's database calls arrive here one operation at a time.
import {
  ErrorCodes,
  validateBrainosDbExecParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { execDocdbOp, startDocdbSweeper } from "../../brainos/docdb-ops.js";
import { respondError } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";

export const brainosDbHandlers: GatewayRequestHandlers = {
  "brainos.db.exec": defineValidatedGatewayMethod(
    "brainos.db.exec",
    validateBrainosDbExecParams,
    ({ params, respond }) => {
      startDocdbSweeper();
      try {
        respond(true, {
          result: execDocdbOp(params.db, params.coll, params.op, params.args ?? {}) ?? null,
        });
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          error instanceof Error ? error.message : String(error),
          code === 11000 ? { details: { type: "duplicate_key", code: 11000 } } : undefined,
        );
      }
    },
  ),
};
