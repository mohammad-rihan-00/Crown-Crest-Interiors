// Public client-facing rate table mirrored verbatim from public/estimate.html CATEGORY_CONFIG
const CATEGORY_CONFIG = Object.freeze({
    budget: Object.freeze({
        key: 'budget',
        label: 'Budget (Essential)',
        minRatePerSqFt: 683,
        maxRatePerSqFt: 1300,
        works: Object.freeze([
            { id: 'full_budget', name: 'Full Home Interiors (Kitchen, Wardrobes, TV Unit, Ceiling & Painting)', share: 1.0, isFull: true },
            { id: 'kitchen_budget', name: 'Laminate Modular Kitchen', share: 0.30 },
            { id: 'wardrobe_budget', name: 'Bedroom Wardrobes', share: 0.32 },
            { id: 'tv_budget', name: 'Basic TV Unit', share: 0.12 },
            { id: 'ceiling_budget', name: 'False Ceiling & Lights', share: 0.16 },
            { id: 'paint_budget', name: 'Painting & Basic Electrical', share: 0.10 }
        ])
    }),
    mid: Object.freeze({
        key: 'mid',
        label: 'Mid-Range (Signature)',
        minRatePerSqFt: 963,
        maxRatePerSqFt: 2400,
        works: Object.freeze([
            { id: 'full_mid', name: 'Full Home Interiors (Better Plywood, Acrylic/Laminate, Soft-Close & Ceiling)', share: 1.0, isFull: true },
            { id: 'kitchen_mid', name: 'Modular Kitchen with Soft-Close & Accessories', share: 0.28 },
            { id: 'wardrobe_mid', name: 'Wardrobes with Lofts', share: 0.30 },
            { id: 'tv_pooja_mid', name: 'TV Unit, Foyer & Pooja Unit', share: 0.20 },
            { id: 'ceiling_mid', name: 'Gypsum Ceiling & Cove Lighting', share: 0.22 }
        ])
    }),
    premium: Object.freeze({
        key: 'premium',
        label: 'Premium (Prestige)',
        minRatePerSqFt: 1330,
        maxRatePerSqFt: 4400,
        works: Object.freeze([
            { id: 'full_prem', name: 'Full Home Interiors (Premium Plywood, Veneer/PU/Acrylic, Feature Walls & Lighting)', share: 1.0, isFull: true },
            { id: 'kitchen_prem', name: 'Premium Modular Kitchen (Acrylic / PU Finish)', share: 0.28 },
            { id: 'wardrobe_prem', name: 'Designer Wardrobes (Veneer / Premium Finish)', share: 0.28 },
            { id: 'wall_prem', name: 'Feature Walls, Panelling & Custom Furniture', share: 0.24 },
            { id: 'ceiling_prem', name: 'Detailed False Ceiling & Designer Lighting', share: 0.20 }
        ])
    })
});

const ALLOWED_SPACE_TYPES = Object.freeze([
    '1 BHK Flat',
    '2 BHK Flat',
    '3 BHK Flat',
    '4 BHK / Duplex Villa',
    'Independent House',
    'Commercial / Office'
]);

const SPACE_TYPE_SET = new Set(ALLOWED_SPACE_TYPES);
const CATEGORY_KEY_SET = new Set(Object.keys(CATEGORY_CONFIG));

function normalizeCategoryKey(input) {
    if (typeof input !== 'string') return '';
    const v = input.trim().toLowerCase();
    if (CATEGORY_KEY_SET.has(v)) return v;
    if (v.includes('essential') || v.includes('budget')) return 'budget';
    if (v.includes('signature') || v.includes('mid')) return 'mid';
    if (v.includes('prestige') || v.includes('premium')) return 'premium';
    return '';
}

function normalizeSpaceType(input) {
    if (typeof input !== 'string') return '';
    const trimmed = input.trim();
    if (SPACE_TYPE_SET.has(trimmed)) return trimmed;
    const lower = trimmed.toLowerCase();
    if (/1\s*bhk/.test(lower)) return '1 BHK Flat';
    if (/2\s*bhk/.test(lower)) return '2 BHK Flat';
    if (/3\s*bhk/.test(lower)) return '3 BHK Flat';
    if (/4\s*bhk|duplex|villa/.test(lower)) return '4 BHK / Duplex Villa';
    if (/independent|house/.test(lower)) return 'Independent House';
    if (/office|commercial|shop|showroom/.test(lower)) return 'Commercial / Office';
    return '';
}

function formatLakhs(amount) {
    return (amount / 100000).toFixed(1).replace(/\.0$/, '');
}

function computeTimelineWindow(totalShare, spaceType) {
    if (totalShare < 0.5) return '~3–5 weeks';
    if (String(spaceType || '').includes('Villa')) return '~10–14 weeks';
    if (String(spaceType || '').includes('3 BHK')) return '~8–10 weeks';
    if (String(spaceType || '').includes('Office')) return '~6–10 weeks';
    return '~6–8 weeks';
}

function calculatePreliminaryEstimate({ categoryKey, spaceType = '2 BHK Flat', sqFt, workIds = [] }) {
    const cleanCat = normalizeCategoryKey(categoryKey);
    if (!cleanCat) {
        return { ok: false, error: 'Category must be budget, mid, or premium.' };
    }

    const numericSqFt = Number(sqFt);
    if (!Number.isFinite(numericSqFt) || numericSqFt < 150 || numericSqFt > 50000) {
        return { ok: false, error: 'Carpet area (sq.ft) must be between 150 and 50,000.' };
    }
    const cleanSqFt = Math.max(200, Math.round(numericSqFt));
    const cleanSpaceType = normalizeSpaceType(spaceType) || '2 BHK Flat';

    const config = CATEGORY_CONFIG[cleanCat];
    const allowedById = new Map(config.works.map(w => [w.id, w]));

    const requestedIds = Array.isArray(workIds) ? workIds.map(x => String(x || '').trim()) : [];
    const matchedWorks = [];
    for (const id of requestedIds) {
        const w = allowedById.get(id);
        if (w && !matchedWorks.some(existing => existing.id === w.id)) {
            matchedWorks.push(w);
        }
    }

    let effectiveWorks = matchedWorks;
    if (effectiveWorks.length === 0 || effectiveWorks.some(w => w.isFull)) {
        effectiveWorks = [config.works[0]];
    }

    let totalShare = 0;
    for (const w of effectiveWorks) {
        totalShare += w.share;
    }
    totalShare = Math.min(1.0, Number(totalShare.toFixed(4)));

    const approxMin = Math.round(cleanSqFt * config.minRatePerSqFt * totalShare);
    const approxMax = Math.round(cleanSqFt * config.maxRatePerSqFt * totalShare);
    const minLakh = formatLakhs(approxMin);
    const maxLakh = formatLakhs(approxMax);
    const timelineWindow = computeTimelineWindow(totalShare, cleanSpaceType);

    return {
        ok: true,
        estimate: {
            categoryKey: cleanCat,
            categoryLabel: config.label,
            spaceType: cleanSpaceType,
            sqFt: cleanSqFt,
            minRatePerSqFt: config.minRatePerSqFt,
            maxRatePerSqFt: config.maxRatePerSqFt,
            totalShare,
            selectedWorkIds: effectiveWorks.map(w => w.id),
            selectedWorkNames: effectiveWorks.map(w => w.name),
            approxMin,
            approxMax,
            formattedRange: `₹${approxMin.toLocaleString('en-IN')} – ₹${approxMax.toLocaleString('en-IN')} (₹${minLakh}L – ₹${maxLakh}L)`,
            timelineWindow,
            milestonesSummary: '30% Advance, 30% Design Lock, 30% Execution, 10% Handover',
            disclaimer: 'Indicative pre-GST planning range before on-site laser measurement and owner approval.'
        }
    };
}

module.exports = {
    CATEGORY_CONFIG,
    ALLOWED_SPACE_TYPES,
    normalizeCategoryKey,
    normalizeSpaceType,
    calculatePreliminaryEstimate
};
