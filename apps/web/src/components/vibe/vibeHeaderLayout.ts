// Width of the row after sidebar controls, safe areas and caption padding.
// A labeled host can include both a battery indicator and a storage action.
export function vibeHeaderLayout(width: number, hosts: number) {
  const labeled = hosts > 1;
  const fitsPrimary = width >= (labeled ? 520 : 320);
  const storageSlots = hosts === 2 && width >= 1120 ? 2 : hosts > 0 && fitsPrimary ? 1 : 0;
  return {
    storageSlots,
    inlineSummary: width >= (labeled ? 816 : 632),
  };
}
