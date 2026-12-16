// Read the real client header shapes Magpie records, with an mtime cache.
import fs from "node:fs"
import path from "node:path"

export function createClientShapeReader() {
  let cache = { path: "", mtime: -1, data: null }
  return function readClientShapes(file) {
    try {
      const st = fs.statSync(file)
      if (file === cache.path && st.mtimeMs === cache.mtime && cache.data) return cache.data
      const data = JSON.parse(fs.readFileSync(file, "utf8"))
      cache = { path: file, mtime: st.mtimeMs, data: data && typeof data === "object" ? data : {} }
      return cache.data
    } catch {
      return {}
    }
  }
}

// Merge headers the built-in profile does not define. Its version-derived UA
// and existing fields always win; captured names are normalized to lower case.
export function applyCapturedClientShapes(out, shapes) {
  for (const [id, shape] of Object.entries(shapes || {})) {
    const p = out[id]
    if (!p || typeof p !== "object" || !shape || typeof shape !== "object" || p.forms) continue
    const base = p.headers && typeof p.headers === "object" ? p.headers : {}
    const groups = { any: { ...(base.any || {}) }, anthropic: { ...(base.anthropic || {}) }, openai: { ...(base.openai || {}) } }
    const seen = new Set(Object.values(groups).flatMap((g) => Object.keys(g)).map((k) => k.toLowerCase()))
    let added = 0
    for (const [name, vals] of Object.entries(shape)) {
      if (!Array.isArray(vals) || !vals.length || name.toLowerCase() === "user-agent") continue
      if (seen.has(name.toLowerCase())) continue
      const key = name.toLowerCase()
      const target = key.startsWith("anthropic-") || key.startsWith("x-stainless-") ? "anthropic" : "any"
      groups[target][key] = String(vals[0])
      seen.add(key)
      added++
    }
    if (added) p.headers = groups
  }
  return out
}
