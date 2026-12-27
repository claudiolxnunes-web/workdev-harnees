/* WorkDev Harness — seletor de elementos injetado no HTML do preview.
 * Comunica com o app pai via postMessage:
 *   pai -> iframe: { source: "workdev-harness", type: "inspect", active: boolean }
 *   iframe -> pai: { source: "workdev-preview", type: "ready" | "inspect-state" | "selected", element? }
 */
;(function () {
  var active = false
  var hover = null
  var label = null

  function ensureOverlay() {
    if (hover) return
    hover = document.createElement("div")
    hover.setAttribute("data-workdev-overlay", "1")
    hover.style.position = "fixed"
    hover.style.pointerEvents = "none"
    hover.style.zIndex = "2147483647"
    hover.style.outline = "2px solid #4f8cff"
    hover.style.background = "rgba(79, 140, 255, 0.12)"
    hover.style.borderRadius = "2px"
    hover.style.display = "none"
    hover.style.transition = "all 60ms linear"
    label = document.createElement("div")
    label.style.position = "absolute"
    label.style.left = "0"
    label.style.top = "-22px"
    label.style.background = "#4f8cff"
    label.style.color = "#fff"
    label.style.font = "11px/1.6 ui-monospace, monospace"
    label.style.padding = "0 6px"
    label.style.borderRadius = "3px"
    label.style.whiteSpace = "nowrap"
    label.style.maxWidth = "420px"
    label.style.overflow = "hidden"
    label.style.textOverflow = "ellipsis"
    hover.appendChild(label)
    document.documentElement.appendChild(hover)
  }

  function cssEscape(s) {
    if (window.CSS && CSS.escape) return CSS.escape(s)
    return String(s).replace(/[^a-zA-Z0-9_-]/g, "\\$&")
  }

  function selector(el) {
    if (!el || el.nodeType !== 1) return ""
    if (el.id) return "#" + cssEscape(el.id)
    var parts = []
    var cur = el
    var guard = 0
    while (cur && cur.nodeType === 1 && cur !== document.body && guard < 6) {
      var part = cur.tagName.toLowerCase()
      if (cur.classList && cur.classList.length) {
        part += "." + Array.prototype.slice.call(cur.classList, 0, 2).map(cssEscape).join(".")
      }
      var parent = cur.parentElement
      if (parent) {
        var sibs = []
        for (var i = 0; i < parent.children.length; i++) {
          if (parent.children[i].tagName === cur.tagName) sibs.push(parent.children[i])
        }
        if (sibs.length > 1) part += ":nth-of-type(" + (sibs.indexOf(cur) + 1) + ")"
      }
      parts.unshift(part)
      cur = cur.parentElement
      guard++
    }
    return ["body"].concat(parts).join(" > ")
  }

  function describe(el) {
    var cs = window.getComputedStyle(el)
    var styleKeys = [
      "color",
      "backgroundColor",
      "fontSize",
      "fontWeight",
      "lineHeight",
      "fontFamily",
      "borderRadius",
      "display",
      "padding",
      "margin",
      "gap",
    ]
    var styles = {}
    for (var i = 0; i < styleKeys.length; i++) {
      var v = cs[styleKeys[i]]
      if (v) styles[styleKeys[i]] = String(v).slice(0, 80)
    }
    var attrKeys = ["id", "class", "name", "type", "placeholder", "href", "src", "alt", "title", "role", "aria-label"]
    var attrs = {}
    for (var j = 0; j < attrKeys.length; j++) {
      var av = el.getAttribute(attrKeys[j])
      if (av) attrs[attrKeys[j]] = av.slice(0, 160)
    }
    var html = ""
    try {
      html = el.outerHTML ? el.outerHTML.slice(0, 600) : ""
    } catch (e) {}
    var r = el.getBoundingClientRect()
    return {
      selector: selector(el),
      tag: el.tagName.toLowerCase(),
      text: String(el.textContent || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200),
      attrs: attrs,
      styles: styles,
      html: html,
      rect: {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
      },
    }
  }

  function post(msg) {
    msg.source = "workdev-preview"
    try {
      var origins = window.__WORKDEV_APP_ORIGINS__ || []
      for (var i = 0; i < origins.length; i++) window.parent.postMessage(msg, origins[i])
    } catch (e) {}
  }

  function setActive(v) {
    active = !!v
    document.documentElement.style.cursor = active ? "crosshair" : ""
    if (!active && hover) hover.style.display = "none"
    post({ type: "inspect-state", active: active })
  }

  function blockEvent(e) {
    if (!active) return
    e.preventDefault()
    e.stopPropagation()
    if (e.stopImmediatePropagation) e.stopImmediatePropagation()
  }

  ensureOverlay()

  window.addEventListener(
    "message",
    function (e) {
      var d = e.data
      if (!d || d.source !== "workdev-harness") return
      var origins = window.__WORKDEV_APP_ORIGINS__ || []
      if (e.source !== window.parent || origins.indexOf(e.origin) === -1) return
      if (d.type === "inspect") setActive(d.active)
      if (d.type === "ping") post({ type: "ready" })
    },
    false,
  )

  window.addEventListener(
    "mousemove",
    function (e) {
      if (!active) return
      var el = document.elementFromPoint(e.clientX, e.clientY)
      if (
        !el ||
        el === hover ||
        !hover ||
        hover.contains(el) ||
        el === document.documentElement ||
        el === document.body
      ) {
        if (hover) hover.style.display = "none"
        return
      }
      var r = el.getBoundingClientRect()
      hover.style.display = "block"
      hover.style.left = r.left + "px"
      hover.style.top = r.top + "px"
      hover.style.width = r.width + "px"
      hover.style.height = r.height + "px"
      label.textContent = selector(el)
      label.style.top = r.top < 24 ? "0" : "-22px"
    },
    true,
  )

  window.addEventListener("mouseover", blockEvent, true)
  window.addEventListener("mouseout", blockEvent, true)
  window.addEventListener("mousedown", blockEvent, true)
  window.addEventListener("mouseup", blockEvent, true)
  window.addEventListener("pointerdown", blockEvent, true)
  window.addEventListener("focusin", blockEvent, true)
  window.addEventListener(
    "submit",
    function (e) {
      blockEvent(e)
    },
    true,
  )
  window.addEventListener(
    "click",
    function (e) {
      if (!active) return
      var el = e.target
      blockEvent(e)
      if (!el || el === hover || !(el instanceof Element)) return
      var info = describe(el)
      setActive(false)
      post({ type: "selected", element: info })
    },
    true,
  )

  post({ type: "ready" })
})()
