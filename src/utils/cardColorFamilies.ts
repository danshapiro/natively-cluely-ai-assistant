/**
 * THE one home for the info-card / provider-card color-family lookup.
 * Formerly duplicated verbatim in SettingsOverlay.tsx and HelpSettings.tsx.
 *
 * Warm rotation (gold/crimson rebrand): blue->gold (accent tokens),
 * cyan->orange, indigo->rose, sky->stone. 'gold' rides the accent tokens so
 * it tracks the theme; the other families are fixed categorical hues.
 * NOTE: rose here is a CATEGORY color, distinct from error-red semantics.
 */

export const getBadgeStyle = (color?: string): string => {
    switch (color) {
        case 'gold': return 'bg-accent-primary/10 text-accent-primary border-accent-primary/20';
        case 'orange': return 'bg-orange-500/10 text-orange-500 border-orange-500/20';
        case 'purple': return 'bg-purple-500/10 text-purple-500 border-purple-500/20';
        case 'teal': return 'bg-teal-500/10 text-teal-500 border-teal-500/20';
        case 'rose': return 'bg-rose-500/10 text-rose-500 border-rose-500/20';
        case 'stone': return 'bg-stone-500/10 text-stone-500 border-stone-500/20';
        case 'green': return 'bg-green-500/10 text-green-500 border-green-500/20';
        default: return 'bg-gray-500/10 text-gray-500 border-gray-500/20';
    }
};

export const getIconStyle = (color?: string, isSelectedItem: boolean = false): string => {
    if (isSelectedItem) return 'bg-accent-primary text-accent-on-accent shadow-sm';
    // For unselected items in list or trigger
    switch (color) {
        case 'gold': return 'bg-accent-primary/10 text-accent-primary';
        case 'orange': return 'bg-orange-500/10 text-orange-600';
        case 'purple': return 'bg-purple-500/10 text-purple-600';
        case 'teal': return 'bg-teal-500/10 text-teal-600';
        case 'rose': return 'bg-rose-500/10 text-rose-600';
        case 'stone': return 'bg-stone-500/10 text-stone-600';
        case 'green': return 'bg-green-500/10 text-green-600';
        default: return 'bg-gray-500/10 text-gray-600';
    }
};
