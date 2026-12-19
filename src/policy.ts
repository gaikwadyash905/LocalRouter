import fs from "node:fs";
import path from "node:path";
import type { LocalRouteDB } from "./db.js";
import type { AccessVerdict, PolicyRule, PrivacyLevel } from "./types.js";

/**
 * Built-in sensitive filename patterns automatically treated as `private`
 * even if the user hasn't explicitly tagged them.
 */
export const DEFAULT_PRIVATE_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/i,
  /(secret|credential|password|token|tax|payroll|medical|passport|aadhaar)/i,
];

const SEVERITY: Record<PrivacyLevel, number> = {
  public: 0,
  internal: 1,
  private: 2,
};

/**
 * Resolves symlinks when the path exists so an agent cannot bypass privacy rules
 * by pointing a symlink at a private directory.
 */
export function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isPathInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export class PolicyEngine {
  constructor(private db: LocalRouteDB) {}

  /**
   * Resolves the effective privacy level for a file path.
   * Rules:
   * 1. Built-in secret filename patterns always force `private`.
   * 2. Among matching CLI-set path rules (exact or parent directory),
   *    the most restrictive level wins (so a parent `private` folder
   *    cannot be accidentally weakened by a sloppy child tag).
   * 3. Default level for untagged files is `internal`.
   */
  resolveLevel(inputPath: string): { level: PrivacyLevel; matchedRule: string; canonicalPath: string } {
    const canonicalPath = canonicalizePath(inputPath);
    const normalizedForRegex = canonicalPath.replace(/\\/g, "/");

    for (const pattern of DEFAULT_PRIVATE_PATTERNS) {
      if (pattern.test(normalizedForRegex)) {
        return {
          level: "private",
          matchedRule: `auto-secret:${pattern.source}`,
          canonicalPath,
        };
      }
    }

    const rules: PolicyRule[] = this.db.listPolicies();
    let effectiveLevel: PrivacyLevel = "internal";
    let matchedRule = "default:internal";
    let matchedAny = false;

    for (const rule of rules) {
      if (isPathInside(canonicalPath, rule.path)) {
        if (!matchedAny || SEVERITY[rule.level] > SEVERITY[effectiveLevel]) {
          effectiveLevel = rule.level;
          matchedRule = `rule:${rule.path} (${rule.level})`;
          matchedAny = true;
        }
      }
    }

    return { level: effectiveLevel, matchedRule, canonicalPath };
  }

  /**
   * Enforces where a file may be processed.
   * `private` and `internal` data are NEVER allowed to leave the local machine.
   */
  checkAccess(inputPath: string, destination: "local" | "remote"): AccessVerdict {
    const { level, matchedRule, canonicalPath } = this.resolveLevel(inputPath);

    if (destination === "remote" && level === "private") {
      return {
        allowed: false,
        level,
        matchedRule,
        canonicalPath,
        reason: "Blocked by LocalRoute policy: private files may only be processed by local models.",
      };
    }

    if (destination === "remote" && level === "internal") {
      return {
        allowed: false,
        level,
        matchedRule,
        canonicalPath,
        reason: "Blocked by LocalRoute policy: internal files require local processing unless tagged public via CLI.",
      };
    }

    return {
      allowed: true,
      level,
      matchedRule,
      canonicalPath,
      reason: "Allowed for local execution.",
    };
  }

  listRules(): { rules: PolicyRule[]; builtInPrivatePatterns: string[] } {
    return {
      rules: this.db.listPolicies(),
      builtInPrivatePatterns: DEFAULT_PRIVATE_PATTERNS.map((r) => r.source),
    };
  }
}
