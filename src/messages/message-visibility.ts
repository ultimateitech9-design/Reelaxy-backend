/** Preview and unread metadata only count messages visible to this viewer. */
export function visibleChatMessageSql(alias: string) {
  const internal = ['__chat_theme__:', '[CONTROL:', '__call_log__:'];
  return [
    `COALESCE(${alias}.deletedForUserIds, '') NOT LIKE CONCAT('%', CHAR(34), :userId, CHAR(34), '%')`,
    `COALESCE(${alias}.deletedForEveryone, 0) = 0`,
    ...internal.map(prefix => `LEFT(${alias}.content, ${prefix.length}) <> '${prefix}'`),
  ].join(' AND ');
}
