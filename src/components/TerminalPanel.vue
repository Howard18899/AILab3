<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import '@xterm/xterm/css/xterm.css'

const emit = defineEmits(['closed'])
const terminalRoot = ref(null)
let terminal
let fitAddon
let socket
let resizeObserver
let resizeFrame
let lastSentSize = ''

function pasteFromBrowser(event) {
  const text = event.clipboardData?.getData('text/plain')
  if (!text || !terminal) return
  event.preventDefault()
  event.stopImmediatePropagation()
  terminal.paste(text)
}

function sendResize(force = false) {
  if (socket?.readyState !== WebSocket.OPEN || !terminal) return
  const size = `${terminal.cols}x${terminal.rows}`
  if (!force && size === lastSentSize) return
  socket.send(JSON.stringify({ type: 'resize', cols: terminal.cols, rows: terminal.rows }))
  lastSentSize = size
}

function fitAndSync() {
  cancelAnimationFrame(resizeFrame)
  resizeFrame = requestAnimationFrame(() => {
    if (!terminalRoot.value?.isConnected) return
    const dimensions = fitAddon.proposeDimensions()
    if (!dimensions?.cols || !dimensions?.rows) return
    if (terminal.cols !== dimensions.cols || terminal.rows !== dimensions.rows) {
      terminal.resize(dimensions.cols, dimensions.rows)
    }
    sendResize()
  })
}

function connect() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const url = new URL(`${protocol}//${location.host}/ws/terminal`)
  url.searchParams.set('cols', terminal.cols)
  url.searchParams.set('rows', terminal.rows)
  socket = new WebSocket(url)
  socket.addEventListener('open', () => {
    sendResize(true)
    terminal.focus()
  })
  socket.addEventListener('message', (event) => {
    try {
      const message = JSON.parse(event.data)
      if (message.type === 'output') terminal.write(message.data)
      if (message.type === 'error') terminal.writeln(`\r\n\x1b[31m${message.data}\x1b[0m`)
      if (message.type === 'exit') terminal.writeln(`\r\n\x1b[90m${message.data}\x1b[0m`)
    } catch {}
  })
  socket.addEventListener('close', () => emit('closed'))
  terminal.onData((data) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }))
  })
}

onMounted(async () => {
  terminal = new Terminal({
    cursorBlink: true,
    fontFamily: "'JetBrains Mono', 'SFMono-Regular', Consolas, monospace",
    fontSize: 13,
    lineHeight: 1.35,
    scrollback: 5000,
    scrollOnUserInput: true,
    smoothScrollDuration: 0,
    theme: {
      background: '#171815', foreground: '#e8e3d8', cursor: '#ff6b35',
      selectionBackground: '#50544a', black: '#171815', brightBlack: '#73776c',
      red: '#ff6b5f', green: '#b8d66a', yellow: '#f4c95d', blue: '#80a9db',
      magenta: '#c49ad9', cyan: '#72c9be', white: '#e8e3d8'
    }
  })
  fitAddon = new FitAddon()
  terminal.loadAddon(fitAddon)
  try {
    terminal.loadAddon(new Unicode11Addon())
    terminal.unicode.activeVersion = '11'
  } catch {}
  terminal.open(terminalRoot.value)
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true
    const key = event.key.toLowerCase()
    const clipboardShortcut = ((event.ctrlKey || event.metaKey) && key === 'v') ||
      (event.shiftKey && key === 'insert')
    return !clipboardShortcut
  })
  terminalRoot.value.addEventListener('paste', pasteFromBrowser, true)
  connect()
  await nextTick()
  fitAndSync()
  resizeObserver = new ResizeObserver(fitAndSync)
  resizeObserver.observe(terminalRoot.value)
  document.fonts?.ready.then(fitAndSync).catch(() => {})
})

onBeforeUnmount(() => {
  cancelAnimationFrame(resizeFrame)
  resizeObserver?.disconnect()
  terminalRoot.value?.removeEventListener('paste', pasteFromBrowser, true)
  socket?.close()
  terminal?.dispose()
})
</script>

<template><div ref="terminalRoot" class="terminal-root"></div></template>
