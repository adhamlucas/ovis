import { describe, expect, it } from "bun:test";
import type { AccessVia, DeviceRole } from "../../../packages/protocol/access.ts";
import type { Access } from "../services/access/access.ts";
import { fapRefusal } from "./fap-routes.ts";

const VIAS: readonly AccessVia[] = ["local", "tailscale", "device", "token", "open", "portal", "relay"];
const ROLES: readonly DeviceRole[] = ["drive", "watch"];

describe("fapRefusal", () => {
  it("lets in the owner's ways that drive, and refuses watch, an open install and Portal, for every via and role", () => {
    const decided: Record<string, string> = {};
    for (const via of VIAS) for (const role of ROLES) {
      const access: Access = { level: "full", via, role };
      decided[`${via}/${role}`] = fapRefusal(access)?.code ?? "in";
    }
    expect(decided).toEqual({
      "local/drive": "in", "local/watch": "read_only",
      "tailscale/drive": "in", "tailscale/watch": "read_only",
      "device/drive": "in", "device/watch": "read_only",
      "token/drive": "in", "token/watch": "read_only",
      "open/drive": "owner_only", "open/watch": "read_only",
      "portal/drive": "owner_only", "portal/watch": "read_only",
      "relay/drive": "in", "relay/watch": "read_only",
    });
  });

  it("answers 401 for nobody known, and 403 for the rest it refuses", () => {
    expect(fapRefusal({ level: "none", reason: "token_required" })).toMatchObject({ status: 401, code: "unauthorized" });
    expect(fapRefusal({ level: "full", via: "device", role: "watch" })).toMatchObject({ status: 403 });
    expect(fapRefusal({ level: "full", via: "open", role: "drive" })).toMatchObject({ status: 403 });
  });
});
