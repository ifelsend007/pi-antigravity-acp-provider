# 项目约定

## 已知时序性测试失败

- `test/late-tool-result.test.ts` 的 `late-*` 测试使用本地 `test/fixtures/fake-agent.mjs`，不会启动真实 `agy`，也不访问 Antigravity 模型或网络。
- 默认并行执行 `npm run check` 时，该文件中的用例可能因机器负载超过其硬编码的 3000ms 超时而失败；单独运行该文件时可以通过。
- 如果全量检查**仅**因这些用例超时失败，先单独运行 `npx vitest run test/late-tool-result.test.ts` 确认通过，然后将该失败记录为已知的时序性偶发问题并忽略，不要为此修改业务代码或测试断言。
- 如果出现断言失败、其他测试文件失败，或该文件单独运行仍失败，则不属于可忽略的既有问题。
