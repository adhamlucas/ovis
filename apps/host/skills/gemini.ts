import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentCommandContext, AgentCommandSource } from "./index.ts";
import { ancestorsToRepoRoot, createWalkBudget, walkSkills } from "./walk.ts";
import type { SlashCommand } from "../../../packages/protocol/protocol.ts";

const descriptions: Record<string, string> = {
  help: "Show help and available commands",
  clear: "Clear conversation history",
  rewind: "Rewind conversation to an earlier turn",
  compress: "Compress session context",
  settings: "Show current settings",
  bug: "Report a bug or provide feedback",
  exit: "Exit Gemini CLI",
  init: "Initialize project settings",
  memory: "Show or edit project memory",
};

const builtins = Object.keys(descriptions);

function normalizeSkillName(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s:]+/g, "-");
}

export const source: AgentCommandSource = {
  builtins,
  descriptions,
  pin: "gemini-cli-0.1.0",
  discover({ home, cwd }: AgentCommandContext): SlashCommand[] {
    const commands: SlashCommand[] = [];
    const budget = createWalkBudget();
    const seen = new Set<string>(builtins);
    const normHome = resolve(home);

    // Precedence: Project skills > Extension skills > User skills
    // Within each tier: .agents/skills > .gemini/skills

    // 1. Project / Workspace skills (.agents/skills, then .gemini/skills) -> origin: "project"
    if (cwd && resolve(cwd) !== normHome) {
      const projectRoots = [
        join(cwd, ".agents", "skills"),
        join(cwd, ".gemini", "skills"),
      ];
      for (const dir of ancestorsToRepoRoot(cwd, home)) {
        if (resolve(dir) === normHome) continue;
        projectRoots.push(join(dir, ".agents", "skills"));
        projectRoots.push(join(dir, ".gemini", "skills"));
      }
      for (const root of Array.from(new Set(projectRoots))) {
        try {
          const stat = statSync(root);
          if (!stat.isDirectory()) continue;
        } catch {
          continue;
        }
        try {
          for (const skill of walkSkills(root, { depth: "one", looseMarkdown: "none", ignoreFiles: false, requireDescription: false, budget })) {
            const raw = typeof skill.fields["name"] === "string" ? skill.fields["name"] : skill.name;
            const name = normalizeSkillName(raw);
            if (!name || seen.has(name)) continue;
            seen.add(name);
            commands.push({
              name,
              description: skill.description || "",
              source: "skill",
              origin: "project",
            });
          }
        } catch {}
      }
    }

    // 2. Extension / Plugin skills (~/.gemini/extensions/<ext>/skills) -> origin: "plugin"
    // Gemini CLI retains only the qualified extension name (e.g. /superpowers:brainstorming)
    const extDir = join(home, ".gemini", "extensions");
    if (existsSync(extDir)) {
      try {
        for (const ext of readdirSync(extDir, { withFileTypes: true })) {
          try {
            if (!ext.isDirectory() && !ext.isSymbolicLink()) continue;
            const extPath = ext.isSymbolicLink() ? realpathSync(join(extDir, ext.name)) : join(extDir, ext.name);
            const skillsPath = join(extPath, "skills");
            if (!existsSync(skillsPath)) continue;
            for (const skill of walkSkills(skillsPath, { depth: "one", looseMarkdown: "none", ignoreFiles: false, requireDescription: false, budget })) {
              const raw = typeof skill.fields["name"] === "string" ? skill.fields["name"] : skill.name;
              const normalized = normalizeSkillName(raw);
              if (!normalized) continue;
              const namespaced = `${ext.name}:${normalized}`;
              if (!seen.has(namespaced)) {
                seen.add(namespaced);
                commands.push({
                  name: namespaced,
                  description: skill.description ? `[${ext.name}] ${skill.description}` : `[${ext.name}]`,
                  source: "skill",
                  origin: "plugin",
                });
              }
            }
          } catch {}
        }
      } catch {}
    }

    // 3. User skills (~/.agents/skills, then ~/.gemini/skills) -> origin: "user"
    const userRoots = [
      join(home, ".agents", "skills"),
      join(home, ".gemini", "skills"),
    ];
    for (const root of userRoots) {
      try {
        const stat = statSync(root);
        if (!stat.isDirectory()) continue;
      } catch {
        continue;
      }
      try {
        for (const skill of walkSkills(root, { depth: "one", looseMarkdown: "none", ignoreFiles: false, requireDescription: false, budget })) {
          const raw = typeof skill.fields["name"] === "string" ? skill.fields["name"] : skill.name;
          const name = normalizeSkillName(raw);
          if (!name || seen.has(name)) continue;
          seen.add(name);
          commands.push({
            name,
            description: skill.description || "",
            source: "skill",
            origin: "user",
          });
        }
      } catch {}
    }

    return commands;
  },
};
