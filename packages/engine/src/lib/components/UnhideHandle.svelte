<script lang="ts">
    /**
     * Where lines are hidden: the thick rule across the boundary, so the gap
     * in the lettering has something to point at, and a small button on it
     * that shows the run again (WPS draws one there; Excel has none, but its
     * double-click on that boundary does the same — the headers wire that to
     * the resizer that shares the boundary).
     *
     * A hidden line cannot be clicked, so without this the only way back was
     * right-clicking a neighbour and knowing that "Unhide" reaches past it.
     */
    interface Props {
        orientation: 'row' | 'col'
        /** Header-space offset (px) of the boundary */
        pos: number
        /** Show the hidden run again */
        onUnhide: () => void
    }

    let { orientation, pos, onUnhide }: Props = $props()

    const ruleStyle = $derived(
        orientation === 'col'
            ? `left: ${Math.max(0, pos - 1.5)}px;`
            : `top: ${Math.max(0, pos - 1.5)}px;`
    )
    // Centred on the boundary, but never pushed off the strip's leading edge
    // (lines hidden before the first one sit at offset 0).
    const buttonStyle = $derived(
        orientation === 'col'
            ? `left: ${Math.max(0, pos - 7)}px;`
            : `top: ${Math.max(0, pos - 7)}px;`
    )
</script>

<div class="rule {orientation}" style={ruleStyle}></div>
<button
    class="unhide {orientation}"
    style={buttonStyle}
    title="Unhide"
    aria-label="Unhide"
    tabindex="-1"
    onmousedown={(e) => {
        // Not a header press: no selection, no resize drag under it.
        e.preventDefault()
        e.stopPropagation()
    }}
    ondblclick={(e) => e.stopPropagation()}
    onclick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onUnhide()
    }}
>
    <svg viewBox="0 0 10 10" aria-hidden="true">
        {#if orientation === 'col'}
            <path d="M4 2 1 5l3 3M6 2l3 3-3 3" />
        {:else}
            <path d="M2 4l3-3 3 3M2 6l3 3 3-3" />
        {/if}
    </svg>
</button>

<style>
    .rule {
        position: absolute;
        background: var(--logisheets-text-muted, #8a8a8a);
        pointer-events: none;
    }
    .rule.col {
        top: 0;
        height: 100%;
        width: 3px;
    }
    .rule.row {
        left: 0;
        width: 100%;
        height: 3px;
    }

    /* Above the resizer handle (z-index 3) that shares the boundary. */
    .unhide {
        position: absolute;
        z-index: 4;
        width: 14px;
        height: 14px;
        padding: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        border: 1px solid var(--logisheets-line, #b8b8b8);
        border-radius: 4px;
        background: var(--logisheets-surface, #fff);
        color: var(--logisheets-text-muted, #555);
        cursor: pointer;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
        opacity: 0.85;
    }
    .unhide.col {
        top: calc(50% - 7px);
    }
    .unhide.row {
        left: calc(50% - 7px);
    }
    .unhide:hover {
        opacity: 1;
        border-color: var(--logisheets-accent, #1a73e8);
        color: var(--logisheets-accent, #1a73e8);
    }
    .unhide svg {
        width: 10px;
        height: 10px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.4;
        stroke-linecap: round;
        stroke-linejoin: round;
    }
</style>
