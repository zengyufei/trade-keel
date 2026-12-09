# 本地门禁输出摘录

```text
$ npm test
> trade-keel-desktop@0.1.0 build
ℹ tests 434
ℹ suites 0
ℹ pass 434
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
> trade-keel-desktop@0.1.0 scan:ipc
静态扫描结果：0 违规
> trade-keel-desktop@0.1.0 scan:storage
存储边界扫描结果：0 违规
> trade-keel-desktop@0.1.0 scan:trade
交易边界扫描结果：0 违规
npm test exit=0

$ npm run typecheck
> tsc -p tsconfig.json --noEmit
typecheck exit=0
```

`git diff --check 42266311..HEAD` 在证据提交后执行，结果随 PR 正文报告。
