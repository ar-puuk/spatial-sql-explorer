import * as path from 'path'
import { runTests } from '@vscode/test-electron'

async function main() {
  const extensionDevelopmentPath = path.resolve(__dirname, '../../../apps/vscode-ext')
  const extensionTestsPath = path.resolve(__dirname, './suite/index')
  const workspacePath = path.resolve(__dirname, '../fixtures')

  try {
    await runTests({
      extensionDevelopmentPath,
      extensionTestsPath,
      // SE_USER_DATA_DIR: a profile of its own, so that parts of the suite (SE_TEST_GLOB) can run at the same time.
      launchArgs: [workspacePath, '--disable-extensions', ...(process.env.SE_USER_DATA_DIR ? [`--user-data-dir=${process.env.SE_USER_DATA_DIR}`] : [])],
    })
  } catch (err) {
    console.error('Failed to run tests:', err)
    process.exit(1)
  }
}

void main()
