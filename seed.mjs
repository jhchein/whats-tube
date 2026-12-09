export const GENRES = {
  28: 'action', 12: 'adventure', 16: 'animation', 35: 'comedy', 80: 'crime',
  99: 'documentary', 18: 'drama', 10751: 'family', 14: 'fantasy',
  36: 'history', 27: 'horror', 10402: 'music', 9648: 'mystery',
  10749: 'romance', 878: 'scifi', 53: 'thriller', 10752: 'war',
  37: 'western', 10759: 'adventure', 10765: 'scifi', 10768: 'war',
  10762: 'family', 10764: 'reality', 10767: 'talk', 10763: 'news', 10766: 'soap'
};

export const CHRISTMAS_KEYWORD = 207317;

export const FILTER_GENRES = {
  action: 'Action', adventure: 'Abenteuer', animation: 'Animation', comedy: 'Komoedie', crime: 'Krimi',
  documentary: 'Dokumentation', drama: 'Drama', family: 'Familie', fantasy: 'Fantasy', history: 'Geschichte',
  horror: 'Horror', music: 'Musik', mystery: 'Mystery', romance: 'Romantik', scifi: 'Science-Fiction',
  thriller: 'Thriller', war: 'Krieg', western: 'Western'
};

// TMDB has no per-title content warnings. These keywords are the closest signal and are often incomplete.
export const CONTENT_FLAGS = {
  violence: { label: 'Gewalt', keywords: [10292, 14707, 13006, 262404, 312898, 336031, 342828, 367145] },
  sex: { label: 'Sex und Nacktheit', keywords: [570, 11534, 267122, 281741, 389252] },
  drugs: { label: 'Drogen', keywords: [726, 11494, 14964] }
};

export const FILTER_LANGUAGES = { any: [], de: ['de'], en: ['en'], 'de-en': ['de', 'en'] };
export const CERTIFICATIONS = [0, 6, 12, 16, 18];

const MOVIE_GENRE_IDS = new Set([28, 12, 16, 35, 80, 99, 18, 10751, 14, 36, 27, 10402, 9648, 10749, 878, 53, 10752, 37]);
const TV_GENRE_IDS = new Set([10759, 16, 35, 80, 99, 18, 10751, 10762, 9648, 10765, 10768, 37, 10764, 10767, 10763, 10766]);

export function genreIds(key, kind) {
  const valid = kind === 'movie' ? MOVIE_GENRE_IDS : TV_GENRE_IDS;
  return Object.entries(GENRES).filter(([id, genre]) => genre === key && valid.has(Number(id))).map(([id]) => Number(id));
}

export const PROVIDERS = [
  { id: 8, name: 'Netflix' },
  { id: 119, name: 'Prime Video' },
  { id: 337, name: 'Disney+' },
  { id: 350, name: 'Apple TV+' },
  { id: 531, name: 'Paramount+' },
  { id: 30, name: 'WOW' }
];

// TMDB reports Prime Video for Germany as 9, while the chip uses 119. Both mean the same service.
export const PROVIDER_ALIASES = { 119: [9] };

export function expandProviders(ids) {
  return [...new Set(ids.flatMap(id => [id, ...(PROVIDER_ALIASES[id] || [])]))];
}

const entries = [
  ['movie', 329865, 'Arrival', 2016, 116, ['scifi', 'drama', 'mystery'], 'Eine Sprachforscherin sucht den Kontakt mit fremden Besuchern. Ruhiges Science-Fiction-Kino ueber Sprache, Zeit und Verstaendigung.'],
  ['movie', 546554, 'Knives Out', 2019, 130, ['crime', 'comedy', 'mystery'], 'Ein Todesfall bringt eine wohlhabende Familie gegeneinander auf. Ein verspieltes Raetsel mit trockenem Humor.'],
  ['movie', 120467, 'The Grand Budapest Hotel', 2014, 100, ['comedy', 'adventure'], 'Ein Hotelangestellter und sein junger Kollege geraten in eine turbulente Geschichte um ein Erbe. Skurril, schnell und liebevoll gestaltet.'],
  ['movie', 346648, 'Paddington 2', 2017, 103, ['comedy', 'family', 'adventure'], 'Ein gutmuetiger Baer versucht ein besonderes Geschenk zu besorgen. Eine warmherzige Komoedie ueber Freundlichkeit und Zusammenhalt.'],
  ['movie', 286217, 'Der Marsianer', 2015, 144, ['scifi', 'adventure', 'comedy'], 'Ein Astronaut muss allein auf dem Mars ueberleben. Er loest ein Problem nach dem anderen mit Einfallsreichtum und Humor.'],
  ['tv', 95396, 'Severance', 2022, 55, ['scifi', 'drama', 'mystery'], 'Angestellte trennen ihre Erinnerungen an Arbeit und Privatleben. Eine kuehle, raetselhafte Serie ueber Identitaet und Kontrolle.'],
  ['tv', 97546, 'Ted Lasso', 2020, 35, ['comedy', 'drama'], 'Ein optimistischer Trainer findet sich im englischen Fussball wieder. Humor, Freundschaft und verletzliche Figuren stehen im Mittelpunkt.'],
  ['tv', 70523, 'Dark', 2017, 55, ['scifi', 'mystery', 'drama'], 'Vermisste Kinder fuehren mehrere Familien auf die Spur einer verschachtelten Geschichte. Duester, konzentriert und voller Verbindungen.'],
  ['tv', 136315, 'The Bear', 2022, 30, ['drama', 'comedy'], 'Ein Koch uebernimmt einen kleinen Familienbetrieb. Die Serie verbindet hektische Kuechenarbeit mit Trauer, Ehrgeiz und Naehe.'],
  ['tv', 107113, 'Only Murders in the Building', 2021, 35, ['comedy', 'crime', 'mystery'], 'Drei Nachbarn untersuchen einen Todesfall im eigenen Haus. Gemuetliches Krimiraetseln trifft auf schrullige Figuren.'],
  ['movie', 438631, 'Dune', 2021, 155, ['scifi', 'adventure', 'drama'], 'Ein junger Erbe wird in den Machtkampf um einen Wuestenplaneten gezogen. Weitraeumige Bilder und politische Konflikte bestimmen den Film.'],
  ['movie', 150540, 'Alles steht Kopf', 2015, 95, ['animation', 'family', 'comedy'], 'Gefuehle werden zu Figuren im Kopf eines Kindes. Ein einfallsreicher Animationsfilm ueber Veraenderung und widerspruechliche Emotionen.'],
  ['movie', 157336, 'Interstellar', 2014, 169, ['scifi', 'adventure', 'drama'], 'Eine Weltraummission sucht eine Zukunft fuer die Menschheit. Grosse wissenschaftliche Fragen treffen auf eine Familiengeschichte.'],
  ['movie', 666277, 'Past Lives', 2023, 106, ['drama', 'romance'], 'Zwei Menschen begegnen sich nach vielen Jahren wieder. Ein ruhiger Film ueber Naehe, Entscheidungen und moegliche andere Leben.']
];

export const STARTER_CATALOG = entries.map(([kind, tmdbId, title, year, runtime, genres, overview]) => ({
  id: `tmdb:${kind}:${tmdbId}`, kind, tmdbId, title, year, runtime, genres, overview,
  source: 'starter', poster: null, imdbId: null, ratings: {}, availability: null
}));
