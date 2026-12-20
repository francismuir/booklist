/** CORS-friendly Open Library & Google Books metadata and synopsis lookup for the browser. */

function decodeHtmlEntities(text) {
  const entities = {
    '&amp;': '&',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&lt;': '<',
    '&gt;': '>',
    '&nbsp;': ' ',
    '&mdash;': '—',
    '&ndash;': '–',
  };
  return text.replace(/&(?:amp|quot|#39|apos|lt|gt|nbsp|mdash|ndash);/gi, (m) => {
    const key = m.toLowerCase();
    return entities[key] ?? m;
  });
}

/**
 * Strip HTML/markdown/URLs and condense text into 1–2 crisp sentences up to maxLen chars.
 */
export function condenseSynopsis(raw, maxLen = 280) {
  if (!raw) return '';
  let text = String(raw);
  // Remove HTML tags
  text = text.replace(/<[^>]+>/g, ' ');
  // Decode common HTML entities
  text = decodeHtmlEntities(text);
  // Convert markdown links [text](url) -> text
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // Strip bare URLs
  text = text.replace(/https?:\/\/\S+/gi, ' ');
  // Collapse whitespace and trim
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return '';

  // Extract sentence boundaries while keeping trailing punctuation
  const sentences = text.match(/[^.!?]+(?:[.!?]+["'”’)\]]*|$)/g) || [text];
  const first = (sentences[0] || '').trim();
  const second = (sentences[1] || '').trim();

  if (first.length > maxLen) {
    const sliced = first.slice(0, maxLen - 1);
    const lastSpace = sliced.lastIndexOf(' ');
    const trimmed = (lastSpace > 40 ? sliced.slice(0, lastSpace) : sliced).replace(/[,;:\-–—\s]+$/, '');
    return `${trimmed}…`;
  }

  if (second) {
    const combined = `${first} ${second}`.trim();
    if (combined.length <= maxLen) {
      return combined;
    }
  }

  return first;
}

function cleanBookTitle(title) {
  return String(title || '').replace(/\s*\([^)]*\)\s*$/, '').split(':')[0].trim();
}

export async function fetchOpenLibrarySynopsis(workKey) {
  if (!workKey) return '';
  try {
    const res = await fetch(`https://openlibrary.org${workKey}.json`);
    if (!res.ok) return '';
    const json = await res.json();
    const raw = typeof json.description === 'string' ? json.description : json.description?.value || '';
    return condenseSynopsis(raw);
  } catch {
    return '';
  }
}

export async function searchBookMetadata(query) {
  const q = String(query || '').trim();
  if (!q) return [];

  const olUrl = `https://openlibrary.org/search.json?q=${encodeURIComponent(q)}&fields=title,author_name,first_publish_year,key,first_sentence&limit=6`;
  const gbUrl = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=6&printType=books`;

  const [olSettled, gbSettled] = await Promise.allSettled([fetch(olUrl), fetch(gbUrl)]);

  const results = [];

  if (olSettled.status === 'fulfilled' && olSettled.value.ok) {
    try {
      const json = await olSettled.value.json();
      for (const doc of json.docs || []) {
        results.push({
          title: doc.title || '',
          author: (doc.author_name || [])[0] || '',
          pub_year: doc.first_publish_year || null,
          work_key: doc.key || null,
          synopsis: '',
          source: 'openlibrary',
        });
      }
    } catch {
      // ignore parse errors
    }
  }

  if (gbSettled.status === 'fulfilled' && gbSettled.value.ok) {
    try {
      const json = await gbSettled.value.json();
      for (const item of json.items || []) {
        const info = item.volumeInfo || {};
        const yrMatch = String(info.publishedDate || '').match(/\b(1[0-9]{3}|20[0-9]{2})\b/);
        results.push({
          title: info.title || '',
          author: (info.authors || [])[0] || '',
          pub_year: yrMatch ? Number(yrMatch[1]) : null,
          work_key: null,
          synopsis: condenseSynopsis(info.description),
          source: 'google_books',
        });
      }
    } catch {
      // ignore parse errors
    }
  }

  // Deduplicate similar title+author pairs while merging missing fields
  const merged = new Map();
  for (const r of results) {
    if (!r.title) continue;
    const k = `${r.title.toLowerCase().trim()}|${r.author.toLowerCase().trim()}`;
    if (!merged.has(k)) {
      merged.set(k, { ...r });
    } else {
      const existing = merged.get(k);
      if (!existing.pub_year && r.pub_year) existing.pub_year = r.pub_year;
      if (!existing.synopsis && r.synopsis) existing.synopsis = r.synopsis;
      if (!existing.work_key && r.work_key) existing.work_key = r.work_key;
    }
  }

  return [...merged.values()];
}

export async function lookupPubYearForBook(title, author) {
  const cleanTitle = cleanBookTitle(title);
  const hits = await searchBookMetadata(`${cleanTitle} ${author || ''}`);
  const surname = String(author || '').trim().split(/\s+/).pop()?.toLowerCase() || '';
  const match =
    hits.find((h) => h.pub_year && (!surname || h.author.toLowerCase().includes(surname))) ||
    hits.find((h) => h.pub_year);
  return match ? { pub_year: match.pub_year, source: match.source } : null;
}

export async function lookupSynopsisForBook(title, author) {
  const cleanTitle = String(title || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (!cleanTitle) return null;
  const surname = String(author || '').trim().split(/\s+/).pop()?.toLowerCase() || '';

  const pickGbSynopsis = (items) => {
    if (!Array.isArray(items) || !items.length) return '';
    const withDesc = items.filter((item) => Boolean(item?.volumeInfo?.description));
    if (!withDesc.length) return '';
    const matched =
      withDesc.find((item) => {
        const authors = (item.volumeInfo.authors || []).join(' ').toLowerCase();
        return surname && authors.includes(surname);
      }) || withDesc[0];
    return condenseSynopsis(matched.volumeInfo.description);
  };

  // Try Google Books first: structured query, then broader query
  const gbQueries = [
    `intitle:${cleanTitle}${surname ? ` inauthor:${surname}` : ''}`,
    `${cleanTitle} ${author || ''}`.trim(),
  ];

  for (const q of gbQueries) {
    try {
      const gbUrl = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=6&printType=books`;
      const res = await fetch(gbUrl);
      if (res.ok) {
        const json = await res.json();
        const synopsis = pickGbSynopsis(json.items || []);
        if (synopsis) return { synopsis, source: 'Google Books' };
      }
    } catch {
      // continue to fallback
    }
  }

  // Fallback to Open Library
  try {
    const olUrl = `https://openlibrary.org/search.json?q=${encodeURIComponent(`${cleanTitle} ${author || ''}`.trim())}&fields=title,author_name,key&limit=6`;
    const res = await fetch(olUrl);
    if (res.ok) {
      const json = await res.json();
      const docs = (json.docs || []).filter((d) => d.key);
      const match =
        docs.find((d) => {
          const authors = (d.author_name || []).join(' ').toLowerCase();
          return surname && authors.includes(surname);
        }) || docs[0];
      if (match?.key) {
        const synopsis = await fetchOpenLibrarySynopsis(match.key);
        if (synopsis) return { synopsis, source: 'Open Library' };
      }
    }
  } catch {
    // ignore
  }

  return null;
}
