import assert from 'node:assert/strict'

// Each fixture has one form. Count submits on the original document so replacing
// the form keeps counting and a navigation invalidates the observer.
export async function observeWorkflowForm(page, key) {
  const read = await page.evaluateHandle((key) => {
    let submits = 0
    document.addEventListener('submit', () => submits++, true)
    return () => ({ submits, raw: localStorage.getItem(key) })
  }, key)
  return async (expected) => {
    const { submits, raw } = await read.evaluate((snapshot) => snapshot())
    assert.equal(submits, expected, 'Unexpected form submission count for ' + key)
    if (expected === 0) assert.equal(raw, null, 'Unexpected stored draft for ' + key)
    return raw === null ? null : JSON.parse(raw)
  }
}
