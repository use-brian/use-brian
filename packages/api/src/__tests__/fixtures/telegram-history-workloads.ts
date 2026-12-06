/** Observable tool sequences. The model arguments, chat text and external
 * responses in these workloads are synthetic. The last call requests optional
 * historical evidence after the current conversation has supplied a usable fact. */
const inspect = 'discoverAvailableTools'
const page = 'readChatHistory'
const search = 'webSearch'
const knowledge = 'searchKnowledge'
const url = 'urlReader'
const archive = 'searchChatHistory'
const mail = 'imapGetMessage'

export const historyWorkloads = {
  inspection: [inspect],
  repeatedInspection: [inspect, inspect],
  pagedInspection: [page, inspect],
  research: [search, knowledge, knowledge, search, url, search, url],
  archive: [page, page, page, archive, archive, inspect],
  mailbox: [inspect, 'imapSearchMessages', mail, mail],
} as const

export type HistoryWorkload = keyof typeof historyWorkloads

export function historyWorkloadScenarios(weighted: boolean) {
  const samples: Record<HistoryWorkload, number> = {
    inspection: 20, repeatedInspection: 1, pagedInspection: 3, research: 1, archive: 1, mailbox: 1,
  }
  let id = 25_000
  return (Object.keys(samples) as HistoryWorkload[]).flatMap(workload =>
    Array.from({ length: weighted ? samples[workload] : 1 }, (_, sample) => ({
      title: `completes after an interrupted optional history read following ${workload}, sample ${sample + 1}`,
      phase: `history-workload-${workload}` as const, workload, incomingId: id++,
    })))
}
