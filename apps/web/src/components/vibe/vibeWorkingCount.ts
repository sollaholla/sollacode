export function vibeWorkingCount(active: number, waiting: number) {
  const total = active + waiting;
  return {
    total,
    label: waiting ? `${active}/${waiting}` : String(active),
    description: waiting ? `${active} active, ${waiting} waiting, ${total} total` : undefined,
  };
}
