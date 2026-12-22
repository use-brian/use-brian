/** [COMP:api/feishu-route] The viewer's Feishu client selects the language, even in a shared room. */
import type { FeishuText, FeishuTranslations } from '@use-brian/channels'
import { describeToolInput, humanizeToolName } from '@use-brian/shared'

function translate(en_us: string, zh_cn: string, zh_tw: string, ja_jp: string): FeishuTranslations {
  return { en_us, zh_cn, zh_tw, zh_hk: zh_tw, ja_jp }
}

export function mapText(text: FeishuTranslations, render: (value: string) => string): FeishuTranslations {
  return translate(render(text.en_us), render(text.zh_cn), render(text.zh_tw), render(text.ja_jp))
}

export const copy = {
  thinking: translate('Thinking...', '正在思考…', '正在思考…', '考えています…'),
  waiting: translate('Waiting for your decision below.', '请在下方确认操作。', '請在下方確認操作。', '下の操作を確認してください。'),
  closed: translate('Request closed.', '请求已结束。', '請求已結束。', '確認は終了しました。'),
  sent: translate('Response sent below.', '回复已发在下方。', '回覆已發在下方。', '下に返信しました。'),
  stopped: translate('Stopped.', '已停止。', '已停止。', '停止しました。'),
  failed: translate("I couldn't complete this reply. Please try again.", '未能完成回复，请重试。', '未能完成回覆，請再試一次。', '返信を完了できませんでした。もう一度お試しください。'),
  error: translate('Something went wrong. Please try again.', '出了点问题，请重试。', '發生錯誤，請再試一次。', 'エラーが発生しました。もう一度お試しください。'),
  empty: translate("I couldn't generate a reply. Please rephrase or try again.", '未能生成回复，请换个说法或重试。', '未能產生回覆，請換個說法或再試一次。', '返信を作成できませんでした。言い換えるか、もう一度お試しください。'),
  question: translate('Allow this action? Reply “allow” or “deny”.', '允许这项操作吗？请回复“允许”或“拒绝”。', '允許這項操作嗎？請回覆「允許」或「拒絕」。', 'この操作を許可しますか？「許可」または「拒否」と返信してください。'),
  allow: translate('Allow', '允许', '允許', '許可'),
  deny: translate('Deny', '拒绝', '拒絕', '拒否'),
}

export function confirmationReply(text: string): string {
  for (const decision of ['allow', 'deny'] as const) {
    if (Object.values(copy[decision]).includes(text.trim())) return decision
  }
  return text
}

// The IM rich-post schema supports Chinese and English. CardKit also
// distinguishes Traditional Chinese and Japanese.
export function richPost(text: FeishuText) {
  const post = (value: string) => ({ title: '', content: [[{ tag: 'md', text: value }]] })
  return typeof text === 'string' ? { zh_cn: post(text) } : { zh_cn: post(text.zh_cn), en_us: post(text.en_us) }
}

export function goalAccepted(message: string) {
  return translate(message, '已接受目标，Autopilot 已开始执行。', '已接受目標，Autopilot 已開始執行。', '目標を受け付けました。Autopilot で実行を開始しました。')
}

export function usageLimit(resetsAt: string | null) {
  const reset = (locale: string) => resetsAt ? new Date(resetsAt).toLocaleString(locale) : ''
  return translate(
    `Running on the standard model: usage limit reached.${resetsAt ? ` Resets ${reset('en')}.` : ''}`,
    `已达到用量上限，正在使用标准模型。${resetsAt ? `额度将于 ${reset('zh-CN')} 重置。` : ''}`,
    `已達到用量上限，正在使用標準模型。${resetsAt ? `額度將於 ${reset('zh-TW')} 重設。` : ''}`,
    `利用上限に達したため、標準モデルを使用しています。${resetsAt ? `${reset('ja')} にリセットされます。` : ''}`,
  )
}

export function phase(message: string): FeishuText {
  switch (message) {
    case 'Researching':
    case 'Researching...': return translate(message, '正在研究…', '正在研究…', '調査中です…')
    case 'Context too large, compacting...': return translate(message, '正在精简上下文…', '正在精簡上下文…', '会話の内容を要約しています…')
    case 'Connection stalled, retrying...': return translate(message, '连接中断，正在重试…', '連線中斷，正在重試…', '接続を再試行しています…')
    case 'Waiting for background workers...': return translate(message, '正在等待后台任务…', '正在等待背景工作…', 'バックグラウンド処理を待っています…')
    case 'Reached tool execution limit': return translate(message, '已达到工具调用上限。', '已達到工具呼叫上限。', 'ツールの実行回数が上限に達しました。')
    case 'Reached maximum conversation turns': return translate(message, '已达到对话轮数上限。', '已達到對話回合上限。', '会話の回数が上限に達しました。')
  }
  if (message.startsWith('System under load')) return translate(message, '系统繁忙，正在整理已有结果。', '系統忙碌，正在整理現有結果。', '混雑のため、ここまでの結果をまとめています。')
  if (message.startsWith('Resuming session from approval')) return translate('Resuming...', '正在继续…', '正在繼續…', '再開しています…')
  if (message.startsWith('Stopped after repeated ')) return translate(message, '工具多次失败，已停止。', '工具多次失敗，已停止。', 'ツールの実行が繰り返し失敗したため停止しました。')
  return message
}

const activities: Record<string, [string, string, string]> = {
  webSearch: ['搜索网页', '搜尋網頁', 'ウェブ検索'],
  googleMapsSearchPlaces: ['搜索 Google 地图', '搜尋 Google 地圖', 'Google マップで検索'],
  googleMapsLookupWeather: ['查询天气', '查詢天氣', '天気の確認'],
  googleMapsComputeRoute: ['规划路线', '規劃路線', '経路の検索'],
  urlReader: ['阅读网页', '閱讀網頁', 'ページの読み取り'],
  discoverAvailableTools: ['查找可用工具', '尋找可用工具', '利用できるツールの確認'],
  loadAvailableTools: ['加载工具', '載入工具', 'ツールの読み込み'],
  readChatHistory: ['查看聊天记录', '查看聊天記錄', '会話履歴の確認'],
  saveMemory: ['保存记忆', '儲存記憶', 'メモリの保存'],
  getMemory: ['查找记忆', '搜尋記憶', 'メモリの検索'],
  mcp_search: ['查找工具', '搜尋工具', 'ツールの検索'],
  mcp_call: ['调用工具', '呼叫工具', 'ツールの使用'],
  spawnWorker: ['委派研究任务', '委派研究工作', '調査の依頼'],
  notionSearch: ['搜索 Notion', '搜尋 Notion', 'Notion の検索'],
  notionCreatePage: ['创建 Notion 页面', '建立 Notion 頁面', 'Notion ページの作成'],
  useSkill: ['使用技能', '使用技能', 'スキルの使用'],
  saveTask: ['保存任务', '儲存任務', 'タスクの保存'],
  updateViewedSkill: ['更新工作区技能', '更新工作區技能', 'ワークスペースのスキルの更新'],
  scheduleCron: ['设置提醒', '設定提醒', 'リマインダーの設定'],
  listCrons: ['查看提醒', '查看提醒', 'リマインダーの確認'],
  deleteCron: ['删除提醒', '刪除提醒', 'リマインダーの削除'],
  updateCron: ['更新提醒', '更新提醒', 'リマインダーの更新'],
  shareCurrentWorkToWorkspace: ['创建工作区聊天', '建立工作區聊天', 'ワークスペースのチャットの作成'],
  readCurrentSlackThread: ['阅读 Slack 讨论串', '閱讀 Slack 討論串', 'Slack スレッドの確認'],
  browserNavigate: ['打开网页', '開啟網頁', 'ページを開く'],
  browserOpenTab: ['打开新标签页', '開啟新分頁', '新しいタブを開く'],
  browserListTabs: ['查看标签页', '查看分頁', 'タブの確認'],
  browserSwitchTab: ['切换标签页', '切換分頁', 'タブの切り替え'],
  browserCloseTab: ['关闭标签页', '關閉分頁', 'タブを閉じる'],
  browserDiscardTask: ['停止浏览器任务', '停止瀏覽器工作', 'ブラウザタスクの停止'],
  browserClick: ['点击网页', '點按網頁', 'ページ内のクリック'],
  browserType: ['在网页中输入', '在網頁中輸入', 'ページへの入力'],
  browserFillForm: ['填写表单', '填寫表單', 'フォームの入力'],
  browserDownloads: ['查看下载记录', '查看下載記錄', 'ダウンロード履歴の確認'],
  browserReadDownload: ['读取下载文件', '讀取下載檔案', 'ダウンロードしたファイルの読み取り'],
  browserUploadFile: ['上传文件', '上傳檔案', 'ファイルのアップロード'],
  browserSnapshot: ['读取页面', '讀取頁面', 'ページの読み取り'],
  browserCurrentUrl: ['查看页面网址', '查看頁面網址', 'ページの URL の確認'],
  runBrowserSkill: ['执行浏览器任务', '執行瀏覽器工作', 'ブラウザタスクの実行'],
  saveBrowserSkill: ['保存浏览器技能', '儲存瀏覽器技能', 'ブラウザスキルの保存'],
  browserExplore: ['浏览网页', '瀏覽網頁', 'ウェブの閲覧'],
}

export function toolActivity(name: string, input?: Record<string, unknown>): FeishuTranslations {
  const description = input && describeToolInput(name, input)
  const english = description || humanizeToolName(name)
  const key = name === 'requestConversationContext' ? 'readChatHistory' : name === 'browserReadPage' ? 'urlReader' : name
  const activity = Object.hasOwn(activities, key) ? activities[key] : undefined
  const target = !activity ? name : !input ? undefined : name === 'mcp_call' ? input.tool
    : ['webSearch', 'googleMapsSearchPlaces', 'notionSearch'].includes(name) ? input.query
    : ['urlReader', 'browserNavigate', 'browserReadPage'].includes(name) ? description?.split(' ').at(-1) : undefined
  const suffix = typeof target === 'string' && target ? ` · ${target}` : ''
  const [cn, tw, ja] = activity ?? activities.mcp_call
  return mapText(translate(english, cn + suffix, tw + suffix, ja + suffix), value => value.slice(0, 140))
}

export function toolTimeline(entries: Array<{ label: FeishuTranslations; done: boolean; failed?: boolean }>): FeishuTranslations {
  if (!entries.length) return copy.thinking
  const lines = (locale: keyof FeishuTranslations) => entries.map(entry =>
    `${entry.failed ? '✗' : entry.done ? '✓' : '⏳'} ${entry.label[locale]}`).join('\n\n')
  return translate(lines('en_us'), lines('zh_cn'), lines('zh_tw'), lines('ja_jp'))
}
