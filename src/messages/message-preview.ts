/** Short notification text for a chat message; null for messages that should not notify. */
export function messagePreview(content: string): string | null {
  const text = String(content || '');
  if (text.startsWith('__call_log__:') || text.startsWith('[CONTROL:') || text.startsWith('__chat_theme__:')) return null;
  if (text.startsWith('__voice_message__:')) return '🎤 Voice message';
  if (text.startsWith('__photo_message__:')) return '📷 Photo';
  if (text.startsWith('__video_message__:')) return '🎥 Video';
  if (text.startsWith('__gift_message__:')) return '🎁 Sent you a gift';
  if (text.startsWith('__gif_message__:')) return 'GIF';
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > 120 ? `${clean.slice(0, 117)}…` : clean;
}
