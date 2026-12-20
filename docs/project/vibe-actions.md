# Vibe action icons

For any coding provider, start with [VibeActionIcon](../../apps/web/src/components/vibe/VibeActionIcon.tsx) and the [compact control styles](../../apps/web/src/components/vibe/vibeCardControls.ts). The action determines the glyph. The surface determines its size, emphasis and label.

## Reuse Steer

A compass opens or starts steering on the board, in its compact menu, in Auto-route and on ticket cards and details. The desktop app uses the same web views. A paper plane still means Send. The overview’s Steering dot reports activity. It does not start an action.

```tsx
<Button type="button" size="xs" className={VIBE_CARD_INTERACTIVE_CONTROL_CLASS} onClick={openSteer}>
  <VibeActionIcon action="steer" size="card" />
  Steer
</Button>

<Button type="button" size="icon-xs" aria-label="Steer board" onClick={openSteer}>
  <VibeActionIcon action="steer" size="toolbar" />
</Button>
```

Use an existing button or menu item so keyboard activation, disabled state and focus feedback stay intact. Keep its accessible name specific, especially when the same control repeats across cards. For an icon alone, also show a tooltip on hover and focus. The decorative SVG inherits color. Choose card, detail, toolbar or heading for the local scale.

## Add an action

For example, import Lucide’s ArchiveIcon, add `archive: ArchiveIcon` to `actionIcons`, then use `<VibeActionIcon action="archive" size="detail" />` beside Archive. The keys define the accepted actions. A new layout can supply its own className or introduce a reusable size. A new interaction can use a different control without a registration or approval step.

Check the rendered control by accessible name. Assert a single matching `svg[data-vibe-action-icon="steer"]`, exercise the action and inspect both themes at desktop and narrow widths. For the Steer check, run from `apps/web`:

```sh
pnpm exec vp test run src/components/vibe/VibeBoardPage.test.tsx -t 'renders board-level Steer controls|steers the selected Auto-route'
```
