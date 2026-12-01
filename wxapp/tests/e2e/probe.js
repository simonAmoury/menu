'use strict'
// E2E 可用性探测：微信开发者工具 CLI 是否安装、miniprogram-automator 是否可用。
// 用法：npm run test:e2e:probe
// 退出码恒为 0（探测不是断言）；加 --strict 时不可用会退出 1，便于 CI 判断。

const fs = require('fs')
const path = require('path')

const projectRoot = path.join(__dirname, '..', '..')
const devtoolsCli = [
  process.env.WECHAT_DEVTOOLS_CLI,
  'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat',
  'C:\\Program Files\\Tencent\\微信web开发者工具\\cli.bat',
  path.join(process.env.LOCALAPPDATA || '', '微信开发者工具', 'cli.bat'),
  path.join(process.env.LOCALAPPDATA || '', 'Programs', '微信开发者工具', 'cli.bat')
].filter(Boolean).find(p => fs.existsSync(p))

let automator = null
try {
  automator = require.resolve('miniprogram-automator')
} catch (e) { /* 未安装 */ }

const configFile = path.join(projectRoot, 'project.config.json')
const config = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {}

const result = {
  projectRoot,
  appid: config.appid || '(missing)',
  miniprogramRoot: config.miniprogramRoot || '(missing)',
  devtoolsCli: devtoolsCli || null,
  automator: automator || null,
  automated: !!(devtoolsCli && automator)
}

console.log(JSON.stringify(result, null, 2))
if (result.automated) {
  console.log('\n✅ 具备自动化 E2E 条件：参照 tests/e2e-checklist.md 的「自动化版」执行。')
} else {
  console.log('\n⚠️ 无法自动化 E2E：')
  if (!devtoolsCli) console.log('  - 未找到微信开发者工具 CLI（微信web开发者工具\\cli.bat），请先在「设置-安全设置」开启服务端口。')
  if (!automator) console.log('  - 未安装 miniprogram-automator（可 npm i -D miniprogram-automator，本次不引入依赖）。')
  console.log('  按 tests/e2e-checklist.md 的「手工版」执行冒烟。')
}
if (process.argv.includes('--strict') && !result.automated) process.exit(1)
