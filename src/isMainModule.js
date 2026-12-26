import { pathToFileURL } from 'node:url'

// A manual `file://${path}` template leaves spaces and other special
// characters un-percent-encoded, while a module's import.meta.url is always
// properly encoded by Node — so on an install path containing a space the
// two would never match and the script would silently exit without doing
// anything. pathToFileURL encodes argv[1] the same way import.meta.url is
// already encoded, so the comparison is exact regardless of the path's
// characters.
export function isMainModule(moduleUrl, argv1) {
  return moduleUrl === pathToFileURL(argv1).href
}
