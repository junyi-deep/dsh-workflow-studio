// Select by stable application key while exercising the same popover as a user.
export async function chooseOption(trigger, value) {
  await trigger.click()
  const escaped = JSON.stringify(String(value))
  await trigger.page().locator('.choice-list [role="option"][data-value=' + escaped + ']').click()
}
