import { tokenize } from "./bm25.js";

/**
 * How well does a stored text answer a recall query? BM25 scores depend on corpus size, so no fixed BM25 cutoff works
 * for both 3 and 3,000 conversations. Coverage does: the share of the query's (rarity-weighted) topic found in the text, 0..1.
 */

/** Words that talk about the conversation or are filler; they say nothing about the topic being recalled. */
const TOPIC_NOISE = new Set(
  tokenize(
    `ask asked asking tell told say said saying discuss discussed discussion talk talked talking mention mentioned chat chatted chatting
     conversation message answer answered question remind reminder recall forget forgot forgotten earlier previously previous past before ago again
     last time first recent recently yesterday today tomorrow tonight morning afternoon evening week month year day monday tuesday wednesday thursday
     friday saturday sunday january february march april may june july august september october november december
     jan feb mar apr jun jul aug sep sept oct nov dec
     we us our ours i im ive id mine you youre youve yours they them their he she his her its
     can could would should will shall might must have has had having get got getting give gave given go went going come came
     still correct right true valid current currently now changed change changes since then same
     thing things stuff something anything anyone someone one ones about any some all more most much many which why whose there here
     please help want wanted need needed like really just also only even ever not no yes ok
     suggest suggested suggestion recommend recommended recommendation advice advise advised
     look looked looking find found think thought thinking decide decided decision settle settled choose chose chosen pick picked
     compare compared comparing shortlist shortlisted list listed wrote write written make made use used using
     whats wheres whos hows wev youv everything suppose supposed once twice way lot put keep kept sure per versus handle deal without
     finally lean leaning toward towards take took taken end ended send sent mention reason trick tip tips approach
     recap summary summarise summarize topic topics couple few far am meant doing super need going prefer preferred explanation
     exactly actually again too very so if than into out up down over between through while were wasnt didnt dont doesnt isnt
     idea ideas detail details info information show shown pull bring back continue left off session history note notes
     name called new old good best other another did done kind sort type whole part end start started plan planned
     के का की को में से पर ने है हैं था थी थे हो और या यह वह ये वो इस उस मैं मैंने मुझे मेरा मेरी मेरे हम हमने हमारी हमारे तुम तुमने आप आपने बारे लिए क्या कौन कौनसा कब कहाँ
     कैसे क्यों कितना बताया बताई बताए बताओ कहा कही पूछा पूछी बात बातें चर्चा सुझाया दिया दी दिए याद पिछली पिछले बार कल आज फिर वही एक भी ही तो
     maine mujhe mera meri mere humne hamne tumne aapne aap tum kya kaun kab kahan kaise kyun ke ka ki ko mein se ne hai hain tha thi the bare baare liye bataya batayi kaha pucha poocha baat yaad
     el la los las un una de del en con por para que qué me te se lo mi tu su es fue era sobre dijiste dije dijimos hablamos recomendaste cuál cuando cuándo ayer
     le les des du une je tu nous vous ce cette est était sur pour avec dit avons parlé quel quelle hier
     der die das ein eine ich du wir sie ist war über mit für hast habe haben gesagt gesprochen welche welcher gestern`,
  ),
);

/** Everyday words for the same thing. Matching through a synonym counts less than matching the word itself. */
const SYNONYMS: string[][] = [
  ["price", "cost", "fee", "rate", "charge", "expensive", "cheap", "budget", "afford", "money", "spend"],
  ["trip", "travel", "vacation", "holiday", "itinerary", "tour", "visit", "getaway", "journey"],
  ["flight", "airline", "plane", "airfare", "fly"],
  ["hotel", "stay", "accommodation", "hostel", "airbnb"],
  ["recipe", "cook", "dish", "meal", "food", "dinner", "lunch", "bake", "eat", "cuisine"],
  ["laptop", "computer", "notebook", "macbook", "pc"],
  ["phone", "mobile", "smartphone", "iphone", "android"],
  ["movie", "film", "cinema"],
  ["show", "series", "tv"],
  ["job", "career", "work", "role", "position", "interview", "employment"],
  ["salary", "pay", "compensation", "wage", "raise"],
  ["car", "vehicle", "automobile", "suv"],
  ["database", "db", "sql", "postgres", "mysql", "sqlite"],
  ["bug", "error", "issue", "crash", "exception", "failure"],
  ["doctor", "medical", "health", "medicine", "symptom"],
  ["exercise", "workout", "gym", "fitness", "training", "routine"],
  ["house", "home", "apartment", "flat", "rent"],
  ["buy", "purchase", "order"],
  ["photo", "picture", "image"],
  ["gift", "present", "birthday"],
  ["learn", "study", "course", "lesson", "tutorial"],
  ["invest", "stock", "fund", "sip", "portfolio"],
  ["kid", "child", "children", "son", "daughter"],
  ["dog", "puppy"],
  ["cat", "kitten"],
  ["host", "deploy", "server", "cloud"],
  ["email", "mail", "newsletter"],
  ["washing", "laundry", "washer"],
  ["fridge", "refrigerator", "appliance"],
  ["bike", "motorcycle", "motorbike", "scooter"],
  ["sleep", "insomnia", "nod", "bedtime"],
  ["run", "jog", "running"],
  ["pain", "ache", "hurt", "sore", "injury"],
  ["auth", "login", "authentication", "session", "token", "jwt"],
  ["loan", "mortgage", "emi", "debt", "prepay"],
  ["emergency", "rainy", "saving", "savings"],
  ["plant", "garden", "leaves", "gardening"],
  ["cold", "cough", "flu", "fever"],
  ["remedy", "cure", "kadha", "tea"],
  ["negotiate", "negotiation", "recruiter", "offer"],
  ["fast", "speed", "quick", "slow", "performance", "latency"],
];
const SYNONYM_OF = new Map<string, Set<string>>();
for (const group of SYNONYMS) {
  const terms = group.flatMap(tokenize);
  for (const t of terms) SYNONYM_OF.set(t, new Set([...(SYNONYM_OF.get(t) ?? []), ...terms.filter((x) => x !== t)]));
}

const ANSWER_ONLY = 0.7;
const VIA_SYNONYM = 0.6;

/** The topic words of a recall query: filler, dates and talk-about-talking removed. */
export function topicTerms(text: string): string[] {
  return [...new Set(tokenize(text))].filter((t) => !TOPIC_NOISE.has(t) && !/^\d{1,2}(st|nd|rd|th)?$/.test(t)).slice(0, 16);
}

export function synonymsOf(term: string): string[] {
  return [...(SYNONYM_OF.get(term) ?? [])];
}

/** Share of the topic covered by a text, 0..1. `primary` (question, topic) counts fully, `secondary` (the answer) less. */
export function coverage(terms: string[], idf: (term: string) => number, primary: Set<string>, secondary: Set<string>): number {
  let total = 0;
  let found = 0;
  for (const t of terms) {
    const w = idf(t);
    total += w;
    if (primary.has(t)) found += w;
    else if (secondary.has(t)) found += w * ANSWER_ONLY;
    else {
      const syn = synonymsOf(t);
      if (syn.some((s) => primary.has(s))) found += w * VIA_SYNONYM;
      else if (syn.some((s) => secondary.has(s))) found += w * VIA_SYNONYM * ANSWER_ONLY;
    }
  }
  return total > 0 ? found / total : 0;
}
