# Release runbook

适用于带二进制的 pre-release（如 `prototype-m0-*`）。目标是保证 **tag、产物内嵌的 `vcs.revision`、源码** 三者一致。

## 发版清单

1. 从目标 commit 的干净 worktree 构建：`git status --porcelain` 必须为空，`git rev-parse HEAD` 等于要发布的 commit。
2. 保留 Go VCS stamping，不要用 `-buildvcs=false` 抹掉来源；除非构建环境确实没有干净仓库，并在 `build.txt` 写明原因。
3. **移 tag 之前**，直接按目标 commit 校验产物（此时不查 tag）：
   ```zsh
   target="$(git rev-parse HEAD)"
   for bin in dist/kline-prototype-*; do
     go version -m "$bin" | grep -q "vcs.revision=$target" || { echo "FAIL: $bin"; exit 1; }
     go version -m "$bin" | grep -q 'vcs.modified=false' || { echo "FAIL: $bin"; exit 1; }
   done
   ```
   任一项不满足就停在这里，不要移动 tag。
4. 第 3 步通过后，才移动/创建 tag；tag 必须指向同一个 commit（annotated tag，message 写清重指原因）。
5. **移 tag 之后**，用 tag 做终检，必须 rc=0：
   ```zsh
   ./scripts/check-release-provenance.sh <tag> <binary> [<binary>...]
   ```
   这一步验证的是“tag 与产物 revision 相等”，不要拿它替代第 3 步的 commit 校验。
6. 第 5 步通过后，替换 release 附件并删除旧产物，确保同名资产只有一份；重新生成 `SHA256SUMS`。
7. release 说明写三行：tag 指向的 commit、产物 `vcs.revision`、构建时间。

## 失败处理

- 第 3 步失败（产物 revision 不等于目标 commit 或 `vcs.modified != false`）：不要动 tag，先修工作区/构建；tag 保持旧状态可回退。
- 第 5 步失败（tag 与产物 revision 不一致）：不要上传附件；先修正 tag 指向，再重跑脚本。

参考：Issue #103、PR #104/#105。
