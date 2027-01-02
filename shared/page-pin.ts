/**
 * The `openwaggle` property of a vault page (OpenWaggle #622, decision 24): `always` loads the page
 * at the start of every Session, `never` keeps it out of Memory, and anything else leaves it to
 * search.
 */
import type { FrontmatterEdit } from './frontmatter-edit.ts'

export const LOAD_PROPERTY = 'openwaggle'
export const ALWAYS = 'always'
export const NEVER = 'never'
/** The property as a reason names it: quoted, so "change openwaggle" never reads as the app's name. */
export const LOAD_PROPERTY_NAMED = `"${LOAD_PROPERTY}"`

/** The edit that pins a page, or unpins it by removing the property. */
export function pinEdit(pinned: boolean) {
  const edit: FrontmatterEdit = pinned
    ? { path: [LOAD_PROPERTY], value: ALWAYS }
    : { path: [LOAD_PROPERTY] }
  return edit
}
