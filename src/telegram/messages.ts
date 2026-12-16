import type { ApprovalMessage } from '../approval/store.js';

const labels = {
  PENDING: '승인 대기',
  APPROVED: '승인',
  REJECTED: '거절',
  EXPIRED: '만료',
  EXECUTING: '실행 중',
  FAILED: '실행 실패',
  UNKNOWN: '결과 확인 필요',
  SUCCEEDED: '실행 완료',
};

export function messageBody(job: ApprovalMessage, chat: number) {
  const text = `Portcall · ${labels[job.state]}\n${job.summary}\n${job.id}`;
  const common = { chat_id: chat, link_preview_options: { is_disabled: true } };
  if (job.message !== null) {
    return { ...common, message_id: job.message, text, reply_markup: { inline_keyboard: [] } };
  }
  return {
    ...common,
    text: text + '\n만료 시각 ' + new Date(job.expires).toISOString(),
    reply_markup: {
      inline_keyboard: [
        [
          { text: '승인', callback_data: 'yes:' + job.id },
          { text: '거절', callback_data: 'no:' + job.id },
        ],
      ],
    },
  };
}
