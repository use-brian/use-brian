// Axe can't resolve text on a gradient. Read rendered background pixels under
// each line, including active row fills. Only the sampling image hides glyphs.
export async function renderedContrast(page, selector) {
  const image = await page.screenshot({
    scale: 'css',
    style:
      selector +
      ', ' +
      selector +
      ' * { -webkit-text-fill-color: transparent !important; text-shadow: none !important; }',
  })
  return page.evaluate(
    async ({ selector, png }) => {
      const img = new Image()
      img.src = 'data:image/png;base64,' + png
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = img.width
      canvas.height = img.height
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      ctx.drawImage(img, 0, 0)
      const background = ctx.getImageData(0, 0, img.width, img.height).data
      const luminance = (r, g, b) => {
        function linear(c) {
          c /= 255
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
        }
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
      }
      const walker = document.createTreeWalker(
        document.querySelector(selector),
        NodeFilter.SHOW_TEXT,
      )
      const results = []
      for (let node; (node = walker.nextNode()); ) {
        const el = node.parentElement
        const text = node.textContent.trim()
        if (
          !text ||
          !el.checkVisibility({ visibilityProperty: true }) ||
          el.closest(':disabled,[aria-disabled=true]')
        )
          continue
        const range = document.createRange()
        range.selectNodeContents(node)
        ctx.clearRect(0, 0, 1, 1)
        ctx.fillStyle = getComputedStyle(el).color
        ctx.fillRect(0, 0, 1, 1)
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
        // Range rectangles include scrolled-out text. Intersect them with
        // every clipping ancestor so only pixels under visible glyphs count.
        let left = 0, top = 0, right = img.width, bottom = img.height
        for (let parent = el; parent; parent = parent.parentElement) {
          const style = getComputedStyle(parent)
          if (style.opacity !== '1' || a !== 255) throw Error('Check opacity of ' + text)
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
          const box = parent.getBoundingClientRect()
          if (style.overflowX !== 'visible') {
            left = Math.max(left, Math.ceil(box.left + parent.clientLeft))
            right = Math.min(right, Math.floor(box.left + parent.clientLeft + parent.clientWidth))
          }
          if (style.overflowY !== 'visible') {
            top = Math.max(top, Math.ceil(box.top + parent.clientTop))
            bottom = Math.min(bottom, Math.floor(box.top + parent.clientTop + parent.clientHeight))
          }
        }
        const fg = luminance(r, g, b)
        let min = Infinity
        for (const rect of range.getClientRects()) {
          for (
            let y = Math.max(top, Math.ceil(rect.top));
            y < Math.min(bottom, Math.floor(rect.bottom));
            y++
          )
            for (
              let x = Math.max(left, Math.ceil(rect.left));
              x < Math.min(right, Math.floor(rect.right));
              x++
            ) {
              const i = (y * img.width + x) * 4
              const bg = luminance(background[i], background[i + 1], background[i + 2])
              min = Math.min(min, (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05))
            }
        }
        if (Number.isFinite(min)) results.push({ text, ratio: Math.floor(min * 100) / 100 })
      }
      return results
    },
    { selector, png: image.toString('base64') },
  )
}
