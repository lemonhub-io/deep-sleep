import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@rspack/cli'
import { rspack, type Compiler, type Configuration } from '@rspack/core'

const dev = process.env.NODE_ENV !== 'production'
const targets = ['chrome >= 105', 'edge >= 105', 'safari >= 16', 'firefox >= 110']
const root = path.dirname(fileURLToPath(import.meta.url))
const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8')
) as { version: string }

const icons = ['favicon.ico', 'apple-touch-icon.png', 'pwa-192.png', 'pwa-512.png']
const shellAssets = new Set(['index.html', 'manifest.webmanifest', ...icons])
const workerSourcePath = path.resolve(root, 'src/pwa/sw.js')

const pwaPlugin = {
  apply(compiler: Compiler) {
    compiler.hooks.thisCompilation.tap('DeepSleepPwa', (compilation) => {
      compilation.fileDependencies.add(workerSourcePath)
      compilation.hooks.processAssets.tap(
        { name: 'DeepSleepPwa', stage: rspack.Compilation.PROCESS_ASSETS_STAGE_REPORT },
        () => {
          const source = readFileSync(workerSourcePath, 'utf8')
          const assets = compilation
            .getAssets()
            .filter(({ name }) => shellAssets.has(name) || name.startsWith('static/'))
            .sort((a, b) => a.name.localeCompare(b.name))
          const hash = createHash('sha256').update(source)
          for (const asset of assets) {
            const body = asset.source.buffer()
            // Node 20 typings reject Buffer as a hash input under TypeScript 7.
            hash.update(asset.name).update(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
          }
          const revision = hash.digest('hex').slice(0, 16)
          const files = assets.map(({ name }) => (name === 'index.html' ? './' : `./${name}`))
          compilation.emitAsset(
            'sw.js',
            new rspack.sources.RawSource(
              `const revision = ${JSON.stringify(revision)}\n` +
                `const files = ${JSON.stringify(files)}\n${source}`
            )
          )
        }
      )
    })
  },
}

const cssLoader = {
  loader: 'builtin:lightningcss-loader',
  options: { targets },
}

type ConfigOptions = {
  /** 开发服务器配置，支持本地接口代理 */
  devServer?: Configuration['devServer']
}

/** 创建前端构建配置 */
export const createConfig = ({
  devServer,
}: ConfigOptions = {}): Configuration => ({
  mode: dev ? 'development' : 'production',
  entry: './src/main.tsx',
  output: {
    path: path.resolve(root, 'dist-worker'),
    // 运行时按当前脚本地址推导资源路径，file:// 下异步 chunk、字体都按相对位置加载
    publicPath: 'auto',
    filename: 'static/js/[name].[contenthash:8].js',
    chunkFilename: 'static/js/async/[name].[contenthash:8].js',
    cssFilename: 'static/css/[name].[contenthash:8].css',
    cssChunkFilename: 'static/css/async/[name].[contenthash:8].css',
    assetModuleFilename: 'static/media/[name].[contenthash:8][ext]',
    clean: true,
  },
  devtool: dev ? 'cheap-module-source-map' : false,
  // 开发模式预编译异步模块，保持首次加载代码高亮和公式时的页面状态
  lazyCompilation: false,
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    // 将 .js 导入路径解析到同名 .ts、.tsx 或 .js 文件
    extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
  },
  module: {
    // CSS Modules 使用默认导出：`import styles from './x.module.css'`
    parser: { 'css/module': { namedExports: false } },
    generator: { 'css/module': { localIdentName: '[local]-[hash:6]' } },
    rules: [
      { test: /\.module\.css$/, type: 'css/module', use: [cssLoader] },
      { test: /\.css$/, exclude: /\.module\.css$/, type: 'css', use: [cssLoader] },
      {
        test: /\.(j|t)sx?$/,
        exclude: /[\\/]node_modules[\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: {
            parser: { syntax: 'typescript', tsx: true },
            transform: { react: { runtime: 'automatic', development: dev } },
            externalHelpers: true,
          },
          env: { targets },
        },
        type: 'javascript/auto',
      },
      { test: /\.(woff2?|ttf|png)$/, type: 'asset/resource' },
    ],
  },
  plugins: [
    // 经典 defer 脚本支持 file:// 页面的资源加载
    new rspack.HtmlRspackPlugin({
      template: './src/index.html',
      scriptLoading: 'defer',
      meta: { 'application-version': version },
    }),
    new rspack.CopyRspackPlugin({
      patterns: [
        { from: path.resolve(root, 'LICENSE'), to: 'LICENSE', toType: 'file' },
        { from: path.resolve(root, 'worker/asset-headers'), to: '_headers', toType: 'file' },
        ...icons.map((name) => ({
          from: path.resolve(root, 'src/assets', name),
          to: name,
          toType: 'file' as const,
        })),
        {
          from: path.resolve(root, 'src/pwa/manifest.webmanifest'),
          to: 'manifest.webmanifest',
          toType: 'file',
        },
      ],
    }),
    ...(dev ? [] : [pwaPlugin]),
  ],
  performance: { hints: false },
  devServer: { port: 8090, ...devServer },
})

// eslint-disable-next-line import/no-default-export
export default defineConfig(createConfig())
