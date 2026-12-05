# Release runbook

适用于带二进制的 pre-release（如 `prototype-m0-*`）。目标是保证 **tag、产物内嵌的 `vcs.revision`、源码** 三者一致。

## 发版清单

1. 从目标 commit 的干净 worktree 构建：`git status --porcelain` 必须为空，`git rev-parse HEAD` 等于要发布的 commit。
2. 保留 Go VCS stamping，不要用 `-buildvcs=false` 抹掉来源；除非构建环境确实没有干净仓库，并在 `build.txt` 写明原因。
3. 对每个产物确认：`go version -m <binary>` 里 `vcs.revision=<commit>`、`vcs.modified=false`。
4. 运行 provenance 检查，必须 rc=0：
   ```zsh
   ./scripts/check-release-provenance.sh <tag> <binary> [<binary>...]
   ```
5. 检查通过后才移动/创建 tag；tag 必须指向产物内嵌的同一个 commit（annotated tag，message 写清重指原因）。
6. 替换 release 附件并删除旧产物，确保同名资产只有一份；重新生成 `SHA256SUMS`。
7. release 说明写三行：tag 指向的 commit、产物 `vcs.revision`、构建时间。

## 失败处理

- 构建失败或 `vcs.modified != false`：不要动 tag，先修工作区/构建；tag 保持旧状态可回退。
- `check-release-provenance.sh` 非零：不要上传附件；按输出定位是 revision 不一致还是脏工作区。

参考：Issue #103、PR #104/#105。
