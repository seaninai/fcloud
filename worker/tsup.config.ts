import { defineConfig } from 'tsup';

// 生产构建：把 @fcloud/shared 一起打包进 worker/dist（与 api/tsup.config.ts 同款做法）。
// 这样运行阶段完全不需要 packages/shared —— 也就不用在镜像里改写它的 exports，
// 那条 `node -e` 换 exports 的步骤（审查意见指出的脆弱点）整个去掉了。
//
// 为什么用 tsup 而不是裸 tsc：
// - shared 的 package.json exports 指向 ./src/index.ts（供 typecheck / vitest 直接吃 TS），
//   裸 tsc 编译 worker 时会把 shared 的 .ts 当外部依赖解析，产出的 import 仍是
//   '@fcloud/shared'，运行时得靠 node_modules 里的源码入口——线上没有 tsc，跑不了。
// - tsup 用 esbuild 把 shared 内联进来，产出的是纯 JS，零运行时依赖解析问题。
//
// 产出的 dist 仍有可读的目录结构（bundle 只合并中继依赖，我们自己每个源文件一个入口）。
export default defineConfig({
  entry: ['src/main.ts', 'src/index.ts', 'src/run-once.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist',
  clean: true,
  splitting: false,
  sourcemap: false, // 生产镜像不需要 source map（少带整份源码进镜像）
  noExternal: ['@fcloud/shared', '@fcloud/web-tools'],
});
