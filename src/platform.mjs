// OS別に利用できる機能の一元判定。動かない機能はそのOSでは公開・受付しない（自動で弱い方式へ切り替えない）。
//
// | 機能                         | Windows | macOS/Linux | 理由                                       |
// |------------------------------|---------|-------------|--------------------------------------------|
// | full-access（native継続）     | ○       | ○           | 公式CLIのapp-server / stream-json          |
// | Codex read-only/workspace-write | ○（MXC）| ○（CLI標準sandbox） | codex execの標準sandbox             |
// | Claude read-only/workspace-write | ○     | ×           | シェルを専用MXCシェル（Windows専用）へ委譲  |
// | agy full-access/read-only     | ○       | ○           | agyの権限規則（OS非依存。workspace-writeは全OSで非対応） |
// | brokered                     | ○       | ×           | 操作子がMXC前提                            |
// | run_isolated_code            | ○（MXC）| Docker明示設定時のみ | 既定のMXCが無い                      |

export function platformFeatures(platform = process.platform, sandboxConfig = {}) {
  const windows = platform === "win32";
  return Object.freeze({
    platform,
    mxc: windows,
    brokered: windows,
    claudeRestricted: windows,
    isolatedCode: windows || sandboxConfig.backend === "docker",
  });
}

export const FEATURES = platformFeatures();

// 親ホストがinstructionsを渡すときの制約（実物のCLIで確認）。
// Claude Code 2.1.358: 4096文字を超えた分は切り捨てる。Codex 0.180.0: ツールを遅延読込みする間は、最初の1行だけを見せる。
// このため最初の1行で何のツール群かを示し、全体を上限内に収める。
export const MAX_INSTRUCTIONS_CHARS = 4096;

/** 親向けルール（PARENT_GUIDE.md）から、このOSで動かない機能の行（- [機能名] …）を除き、除いたことを短く案内する。 */
export function parentInstructions(guide, features = FEATURES) {
  const lines = guide.split(/\r?\n/).flatMap(line => {
    const [, name, rest] = line.match(/^- \[(\w+)\] (.*)$/) || [];
    return !name ? [line] : features[name] ? [`- ${rest}`] : [];
  });
  const missing = [...(!features.claudeRestricted ? ["Claudeのread-only/workspace-write"] : []),
    ...(!features.brokered ? ["brokered（非信頼の子の隔離。信頼できない作業は委譲しない）"] : []),
    ...(!features.isolatedCode ? ["run_isolated_code"] : [])];
  if (missing.length) lines.splice(1, 0, `このOS（${features.platform}）で使えない機能: ${missing.join("、")}。`);
  return lines.join("\n").trimEnd();
}
