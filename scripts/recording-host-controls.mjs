import { resolve } from 'node:path'
import { expect } from '@playwright/test'

// Only used with the freshly provisioned DSH test profile. The temporary
// library has no source documents or connection to the user's libraries.
const name = '录制验收库'
export async function createTestLibrary(page) {
  await page.getByRole('button', { name: '知识库', exact: true }).click()
  await page.getByRole('button', { name: '新建知识库', exact: true }).click()
  const create = page.getByRole('dialog', { name: '新建知识库' })
  await create.getByRole('textbox').first().fill(name)
  await create.getByRole('button', { name: '创建', exact: true }).click()
  await expect(create).toBeHidden()
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible()
}

export async function verifyLibrarySelection(page, screenshot) {
  const open = page.getByRole('button', { name: '配置当前会话的知识库' })
  const grant = page.getByRole('dialog', { name: '会话知识库' })
  const item = grant.getByRole('checkbox', { name })
  const save = grant.getByRole('button', { name: '保存选择' })
  await open.click()
  await grant.getByRole('tab', { name: '知识源' }).click()
  await grant.getByRole('tab', { name: '知识库' }).click()
  await expect(item).not.toBeChecked()
  await grant.getByText(name, { exact: true }).first().click()
  await expect(item).toBeChecked()
  await save.click()
  await expect(grant).toBeHidden()
  await open.click()
  await expect(item).toBeChecked()
  if (screenshot) await page.screenshot({ path: screenshot })
  await grant.getByRole('button', { name: '清空当前会话的全部知识库选择' }).click()
  await save.click()
  await expect(grant).toBeHidden()
  await open.click()
  await expect(item).not.toBeChecked()
  await grant.getByRole('button', { name: '取消更改' }).click()
  await expect(grant).toBeHidden()
  console.log('Native knowledge selection, persistence and removal passed.')
}

export async function changeRecordingModel(page, chosenModel, out) {
  const chat = page.locator('.workflow-guest .workflow-native-chat')
  const selected = new RegExp(chosenModel.replaceAll('.', '\\.'))
  const model = chat.getByRole('button', { name: /Select model|选择模型/ }).first()
  await model.click()
  await page
    .getByRole('menuitem', { name: /^(Model|模型)/i })
    .first()
    .click()
  const choice = page.getByText(chosenModel, { exact: true }).last()
  await expect(choice).toBeVisible()
  if (out) await page.screenshot({ path: resolve(out, 'model.png') })
  await choice.click()
  await expect(model).toHaveAccessibleName(selected)
  const access = chat.getByRole('button', { name: /Access mode|访问模式|权限模式/ }).first()
  await access.click()
  await page
    .getByText(/^(Read Only|仅可查看|只读)$/i)
    .last()
    .click()
  await expect(access).toHaveAccessibleName(/Read Only|仅可查看|只读/i)
  await access.click()
  const workspace = page.getByText(/^(Workspace Write|工作区内修改|工作区写入|工作区可写)$/i).last()
  await expect(workspace).toBeVisible()
  if (out) await page.screenshot({ path: resolve(out, 'permissions.png') })
  await workspace.click()
  await expect(access).toHaveAccessibleName(/Workspace Write|工作区内修改|工作区写入|工作区可写/i)
  await expect(model).toHaveAccessibleName(selected)
  console.log('Recording model changed, read-only and workspace-write modes verified')
}
