/**
 * What does this message need? One deterministic decision (regex only: no network, no model, microseconds) made before any
 * retrieval or model call, and recorded in the turn's trace with its reasons.
 *
 * Recall is decided by who said what to whom, never by a date or a lone verb: "what did I ask yesterday" refers to this
 * assistant's past conversations, "what did the Fed say yesterday" does not.
 */

// ── Fresh web facts ─────────────────────────────────────────────────────────
const FRESH_CUE =
  /\b(latest|newest|current(ly)?|today'?s|right now|as of|this (week|month|year|weekend|season)|news|breaking|headlines?|prices?|pricing|stocks?|share price|market cap|exchange rate|scores?|standings|weather|forecast|release[sd]?|releasing|launch(es|ed|ing)?|upcoming|schedule[sd]?|trailer|announce[sd]?|rumou?rs?|who (won|wins|is the (current|new|ceo|cto|cfo|president|prime minister|chancellor|governor|mayor|coach|champion))|ceo|net worth|population|20(2[4-9]|3\d))\b/i;
/** A day alone is a cue only in a question or a bare topic ("gold rate today"), not in "Yesterday was so rough". */
const FRESH_DAY = /\b(?:today|tonight|tomorrow|yesterday)\b/i;
const FRESH_EVENT =
  /\bwhat(?:'?s| is| has)? (?:happen(?:ed|ing|s)|going on)\b|\bwho(?:'?s| is) (?:the )?(?:\w+ ){0,3}(?:pm|president|minister|governor|mayor|captain|coach|chair(?:man|woman|person)?|head of)\b|\bhow much (?:is|are|does|do)\b.*\b(?:cost|now|these days|worth)\b|\b(?:is|are) .{2,40}\b(?:down|out yet|available yet|still (?:open|alive|available|free))\b|\bdid .{2,40}\b(?:win|lose|resign|die|pass|launch|raise)\b|\b(?:when|what time) (?:is|does|do|are) .{2,50}\b(?:next|out|start|play|playing|release|open)\b|\blast (?:night|week|weekend|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
/** Public things that change, asked about in the present ("train strike in france still on?", "points table for the ISL"). */
const FRESH_STATE =
  /\b(?:right now|rn|at the moment|these days|so far|this (?:morning|afternoon|evening)|(?:is|are|still) (?:on|over|open|down|out|available)\??$|points? table|league table|leaderboard|box office|waiting (?:list|time)|appointments? available|outage|strike|election|poll results?|interest rates?|mortgage rates?|repo rate|recent (?:papers?|studies|research|news|updates?|developments?|posts?|articles?|reviews?)|how much (?:is|are|does|do) (?:a|an|the)?\b.{3,50}(?:cost|on amazon|on flipkart|now|in (?:india|the us|uk|europe)))\b|(?:is|are|still) (?:on|over|open|down|out|available)\s*\?\s*$/i;
/** A public person or body said, decided or did something: news, whatever the tense. */
const FRESH_ACTOR =
  /\b(?:minister|president|governor|chancellor|(?:the|state|indian|us|uk) (?:government|govt|supreme court|parliament|senate|congress)|\bcm\b|\bpm\b|central bank|\bfed\b|\brbi\b|\bsebi\b|company|police|court|ministry|airline|team|club|opposition)\b.{0,60}\b(?:sa(?:id|y|ys)|told|mention(?:ed|s)?|announc\w*|respond\w*|propos\w*|approv\w*|ban(?:ned|s)?|rais(?:ed|es)|cut|resign\w*|sign(?:ed|s)?|rul(?:ed|ing))\b/i;
/** "Has X increased its fee?", "Did they fix the outage?": a change in the world since some earlier point. */
const FRESH_CHANGE = /^(?:has|have|did)\s+(?!(?:i|we|you|u|my|our)\b).{2,80}\b(?:increas\w*|decreas\w*|rais\w*|cut|chang\w*|fix\w*|launch\w*|releas\w*|announc\w*|respond\w*|approv\w*|ban\w*|clos\w*|open\w*|w[io]n|lost|lose|confirm\w*|start\w*|end(?:ed)?|happen\w*)\b/i;
/** Things quoted, sold, ranked or regulated: their value is whatever it is now. */
const FRESH_MARKET =
  /\b(?:cheapest|lowest|best) (?:\w+ ){0,3}(?:flights?|fares?|deals?|tickets?|price)\b|\b(?:flights?|fares?) (?:from|to|between)\b|\b(?:gold|silver|petrol|diesel|onion|dollar|lpg|going|fd|loan)\s+rates?\b|\b(?:sensex|nifty|nasdaq|dow|bitcoin|rupee|dollar|yen|euro)\b.{0,30}\b(?:fall|fell|rise|rose|drop\w*|hit|low|high|gain\w*|crash\w*|clos\w*|at)\b|\bnew (?:\w+ ){0,2}(?:rules?|law|policy|guidelines|codes?|tax|slabs?|timings?)\b|\b(?:rules?|law|policy|guidelines) (?:changed?|update[sd]?)\b|\b(?:recalls?|reviews?) (?:on|of|for) (?:the )?[A-Z]|\btop of the\b.{0,30}\b(?:league|table|charts?)\b|\bstatus of\b|\b(?:sale|offer) on (?:amazon|flipkart|myntra)\b/i;
/** Who won, how a team did, who got voted out: results of public events. */
const FRESH_RESULT =
  /\bhow did (?!(?:i|we|you|u|my|our|it)\b)(?:\w+ ){1,4}(?:do|play|perform|fare|finish)\b|\bwho (?:got|was|were|has been) (?:evicted|eliminated|elected|appointed|arrested|fired|signed|selected|nominated)\b|\bdid (?:both|either|they|he|she|the \w+)\b.{0,40}\b(?:sign|agree|qualify|win|lose|find|catch|arrest)\b|\b(?:have|has) (?:they|anyone|anybody|he|she|it) (?:\w+ )?(?:found|gone|caught|signed|won|said|been|resigned|fixed)\b|\bi (?:heard|read|saw)\b.{3,120}\?/i;
const FRESH_CUE_INTL =
  /(\bmatch (?:du|de|des)\b.{0,40}\b(?:hier|soir)\b|\b(?:bhav|bhaav|daam|mausam|khabar)\b|\baaj ka\b|स्कोर|मैच|दाम|भाव|चुनाव|\b(?:ayer|hier|gestern)\b.{0,60}\b(?:presidente?|président|präsident|kanzler|gobierno|gouvernement|regierung|ministr\w*|minister)|\b(?:presidente?|président|präsident|kanzler|gobierno|gouvernement|regierung|ministre|ministro)\b.{0,60}\b(?:ayer|hier|gestern|hoy)|今天|今日|最新|新闻|新聞|天气|天氣|股价|आज|ताज़ा|ताजा|मौसम|समाचार|खबर|कीमत|\bhoy\b|noticias|aujourd'?hui|actualités|météo|\bheute\b|nachrichten|wetter|\baktuelle?[nrs]?\b|\bactuel(?:le)?s?\b|\bclima\b|precio|prix d|preis)/i;
/** Cue words used in their timeless sense: concepts, history, definitions. */
const TIMELESS =
  /\b(price elasticity|stock (?:photo|cube|exchange work)|electric(?:al)? current|alternating current|direct current|current (?:flow|divider)|score a goal|history of|meaning of|definition of|difference between|how (?:do|does) .{2,60}\bwork\b|why (?:do|does|is|are) .{2,60}\bcalled\b)/i;

const CURRENCY_WORDS = /\b(usd|eur|inr|gbp|jpy|cad|aud|chf|cny|dollars?|euros?|rupees?|yen|btc|bitcoin|eth|ethereum)\b|[$€£₹¥]/i;
/** Weather questions are answered by the get_weather tool. */
const WEATHER_QUESTION = /\b(weather(?! (?:dept|department|office))|umbrella|humidity|humid|temperature in|uv index)\b|\b(?:will|is) it (?:be |going to |gonna )*(?:rain|snow|cold|hot|warm|sunny|windy|humid)|\bhow (hot|cold|warm) (?:is|will)\b/i;
/** Currency conversion is live data, unlike unit conversion (answered by the convert_currency tool). */
const CURRENCY_CONVERSION =
  /\b(convert|exchange|rate|worth)\b.*(\b(usd|eur|inr|gbp|jpy|cad|aud|chf|cny|dollars?|euros?|rupees?|yen|btc|bitcoin|eth|ethereum)\b|[$€£₹¥])|\b(usd|eur|inr|gbp|jpy)\s+(to|in)\s+(usd|eur|inr|gbp|jpy)\b/i;

const GREETING_RE =
  /^(hi+|hello+|hey+( there)?|yo|sup|thanks?( you| a lot| so much)?|thank you( so much)?|ok(ay)?|cool|nice|great|bye|good (morning|evening|night|afternoon)|gm|gn|hola|namaste|namaskar|salut|bonjour|ciao|hallo|danke( sch[oö]n)?|gracias|merci|obrigado|你好|您好|谢谢|こんにちは|ありがとう|안녕(하세요)?|привет)[ !.?,~]*$/iu;

const TASK_RE =
  /^(please |pls )?(can you |could you |would you |kindly )?(help me (to )?)?(explain|write|rewrite|translate|summari[sz]e|fix|debug|refactor|generate|solve|draft|compose|define|implement|code|create|make|proofread|edit|improve|paraphrase|rephrase|brainstorm|outline|optimi[sz]e|review|format|describe|teach|schedule|suggest|recommend|plan)\b/i;

const UNIT =
  "(?:km|kilomet(?:er|re)s?|m|met(?:er|re)s?|cm|mm|mi|miles?|ft|feet|foot|in|inch(?:es)?|yd|yards?|kg|g|grams?|lbs?|pounds?|oz|ounces?|l|lit(?:er|re)s?|ml|gal|gallons?|°?c|°?f|celsius|fahrenheit|kelvin|mph|kph|km/h|hours?|minutes?|mins?|seconds?|secs?|days?|weeks?|months?|years?|bytes?|kb|mb|gb|tb)";
const UNIT_CONVERSION = new RegExp(`\\b\\d+(?:[.,]\\d+)?\\s*${UNIT}\\b\\s+(?:to|in|into|=)\\s+(?:\\d+\\s*)?${UNIT}\\b`, "i");
const PURE_EXPRESSION = /^[\s\d+\-*/^%().,x×÷=?]+$/;

export function isGreeting(message: string): boolean {
  return GREETING_RE.test(message.trim());
}

/** Arithmetic, percentages, unit conversion ("12 * 7", "15% of 80", "5 km to miles"). Currency is NOT included. */
export function isCalculation(message: string): boolean {
  const m = message.trim();
  if (!/\d/.test(m) || CURRENCY_WORDS.test(m)) return false;
  if (PURE_EXPRESSION.test(m)) return /[+\-*/^%×÷]|\dx\d/i.test(m);
  if (/\d+(?:[.,]\d+)?\s*%\s*(?:of|de)\b/i.test(m)) return true;
  if (/\b(calculate|compute|evaluate|solve|calcul\w*|berechn\w*|hesapla\w*)\b|计算|算一下/i.test(m)) return true;
  if (/\b(plus|minus|times|divided by|multiplied by|squared|cubed|sqrt|square root|cube root|factorial|modulo)\b/i.test(m)) return true;
  return UNIT_CONVERSION.test(m);
}

/** "What day/time/date is it", time zones, "how many days until ...": answered from the clock, not the web. */
export function isDateTimeQuestion(message: string): boolean {
  const m = message.trim();
  return (
    /\bwhat (day|time|date|year|month)\b.*\b(is it|today|now)\b/i.test(m) ||
    /\bwhat(?:'?s| is) (?:the |today'?s )?(?:current )?(?:date|day|time)\b/i.test(m) ||
    /\btime ?zones?\b/i.test(m) ||
    /\b\d+ (?:days?|weeks?|months?) (?:before|after|from) (?:today|now|tomorrow|yesterday)\b|\bdays? (until|till|since|between)\b|\bhow many (days|weeks|months|hours|minutes) (until|till|since|between|from|are (in|left))\b/i.test(m)
  );
}

/** The message points at something the user attached ("this file", "the pdf", "report.docx"). */
export function referencesAttachment(message: string): boolean {
  return (
    /\b(this|the|that|my|attached|uploaded|enclosed|these|those)\s+(\w+\s+)?(files?|pdfs?|documents?|docx?|images?|pictures?|photos?|screenshots?|spreadsheets?|sheets?|csv|excel|slides?|decks?|resume|cv|attachments?|uploads?|zip)\b/i.test(message) ||
    /\battach(ed|ments?)\b|\buploaded\b/i.test(message) ||
    /\b[\w-]+\.(pdf|docx?|xlsx?|csv|pptx?|png|jpe?g|gif|txt|md|json)\b/i.test(message)
  );
}

/** Asks to remember or forget something: handled by the memory tools, not the web. */
export function isSaveOrForget(message: string): boolean {
  return /\b(remember (that|this|my|i|me|to)|please remember|keep in mind|save (this|that|it|my)\b|add (this|that|it) to (my )?memory|note (that|this)( down)?|don'?t forget|forget (that|this|about|my|what|everything)|delete (that|this|my) (memory|note)|stop remembering|from now on|going forward|always (answer|reply|respond|call me|use))\b/i.test(message);
}

// ── Recall ──────────────────────────────────────────────────────────────────
/** Things a user and an assistant do together in a chat. */
const TALK_BASE = "ask|tell|say|discuss|talk|mention|chat|compare|shortlist|decide|agree|settle|choose|pick|plan|conclude|cover|go over|look at|look into|figure out|come up with|work on|work out|end up|share|give|send|paste|land on|go with|speak";
const TALK_PAST =
  "asked|told|said|discussed|talked|mentioned|chatted|compared|shortlisted|decided|agreed|settled|chose|picked|planned|concluded|covered|went over|looked at|looked into|figured out|came up with|worked on|worked out|shared|sent|pasted|landed on|went with|spoke|wrote|drafted|listed|narrowed|put together|were (?:discussing|talking|comparing|planning|looking|working|chatting)|was (?:asking|telling|talking|looking)";
const YOU_PAST =
  "said|told|taught|laid out|walked me through|suggested|recommended|mentioned|gave|listed|wrote|explained|answered|advised|quoted|showed|helped|came up with|picked|proposed|drafted|shared|calculated|estimated|sent|made|created|found|warned|claimed|called|described|planned|outlined|put together";

/** Any past-tense verb, by grammar rather than by list ("need", "feed", "speed" only look like one). */
const PAST_VERB =
  "(?!(?:need|feed|speed|proceed|exceed|succeed|bleed|breed|embed|indeed|used|supposed)\\b)(?:[a-z]{2,}ed|said|told|gave|given|made|did|done|wrote|written|went|gone|had|sent|found|thought|knew|got|came|chose|chosen|drew|drawn|read|put|set|left|kept|meant|taught|built|spoke|began|ran|saw|picked|cut|dug|led)";
/** The assistant as the subject of a past-tense verb: only an earlier answer can be meant. Not "if you mixed ...". */
const YOU_DID = new RegExp(`(?<!\\b(?:if|when|whenever|once|unless|until|have|had|did|as though|like|wish|before|after)\\s)\\b(?:you|u)(?:'d|'ve|\u2019d|\u2019ve| had| have)?\\s+(?:already\\s+|just\\s+|once\\s+|even\\s+|originally\\s+|initially\\s+)?${PAST_VERB}\\b`, "i");
const PAST_POINTER = "(?:earlier|previous|last|past|prior|old|older|original|first)";
const OUR_OUTPUT = "(?:answers?|repl(?:y|ies)|chats?|conversations?|discussions?|sessions?|questions?|messages?|suggestions?|recommendations?|advice|explanations?|estimates?|versions?|drafts?|notes|summar(?:y|ies)|lists?|plans?)";
const DAY_NAME = "(?:yesterday|today|last (?:night|week|month)|this (?:morning|week)|(?:last )?(?:mon|tues|wednes|thurs|fri|satur|sun)day)";

const RECALL_STRONG: [string, RegExp][] = [
  ["asks what we/I said before", new RegExp(`\\b(?:did|have|had|didn'?t|haven'?t)\\s+(?:i|we)\\s+(?:ever\\s+|already\\s+|just\\s+)?(?:${TALK_BASE}|${TALK_PAST})\\b`, "i")],
  ["asks what the assistant said before", new RegExp(`\\b(?:did|have|had|didn'?t)\\s+(?:you|u)\\s+(?:ever\\s+|already\\s+)?(?:${YOU_PAST}|say|tell|suggest|recommend|mention|give|list|write|explain|answer|advise|quote|propose|pick|call|find|estimate)\\b`, "i")],
  ["refers to what the assistant told the user", new RegExp(`\\b(?:you|u)\\s+(?:had\\s+|have\\s+|already\\s+|once\\s+|just\\s+)?(?:${YOU_PAST})\\b(?!\\s+(?:up|by mistake))`, "i")],
  ["refers to something discussed together", new RegExp(`\\bwe(?:'d| had| have)?\\s+(?:${TALK_PAST})\\b`, "i")],
  ["refers to something the user told the assistant", /\bi(?:'d| had| have|'ve)?\s+(?:already\s+)?(?:told|asked|gave|showed|sent)\s+(?:you|u)\b|\bi\s+(?:asked|was asking)\s+about\b|\b(?:that|which|what|like|as)\s+i\s+(?:asked|mentioned|said|told|described|shared|pasted)\b(?!\s+(?:my|him|her|them|the|to))|\bi\s+(?:mentioned|said|asked|brought up)\b.{0,40}\b(?:earlier|before|last (?:time|week|month)|yesterday|ago|to you)\b/i],
  ["refers to an earlier conversation", /\b(?:our|my|the|this|that|a|any)\s+(?:last|previous|earlier|past|prior|old|other|recent)\s+(?:\w+\s+)?(?:chats?|conversations?|discussions?|sessions?|questions?|messages?|threads?)\b|\b(?:our|my)\s+(?:chats?|conversations?|discussions?)\b|\blast time (?:we|i)\b|\b(?:chat|conversation|discussion|thread)s? (?:about|on|from|where|we had|i had)\b.*\b(?:about|yesterday|last|ago|had|we|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i],
  ["asks whether the assistant remembers", /\b(?:do|can|did|d'?you|u) (?:you |u )?(?:still )?(?:remember|recall)\b|\bremember (?:when|what|the|how|that time|where|which|our)\b|\bremind me (?:again )?(?:what|which|who|where|when|how|why|of|about)\b|\brefresh my memory\b/i],
  ["resumes earlier work", /\b(?:where (?:we|i) left off|pick(?:ing)? (?:up|back up)\b.{0,30}\b(?:left|from|where)|continue (?:our|my|with (?:our|the)|the)\b.{0,50}\b(?:from|yesterday|last|earlier|before|we)|(?:back|going back|return(?:ing)?) to (?:our|what we|the \w+ (?:we|i|you)))\b/i],
  ["asks about the assistant's earlier answer", /\byour\s+(?:\w+\s+)?(?:answers?|suggestions?|recommendations?|advice|lists?|estimates?|numbers?|explanations?|picks?)\b.{0,40}\b(?:from|on|about|last|yesterday|earlier|before|still|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i],
  ["asks to be told a past detail again", /\b(?:what|which|who|where)\s*(?:was|were|'?s)\s+(?:the|that|those|these|my)\b.{2,80}\bagain\s*\??$/i],
  ["asks what the assistant knows about the user", /\bwhat (?:do|have) (?:you|u) (?:know|got|remember|have|learn(?:ed|t)?|saved?|stored?)(?: saved| stored)? (?:about|on) (?:me|my)\b|\bwho am i\b/i],
  ["asks about the history of our chats", /\b(?:everything|anything|all|topics?|things?|stuff|what|which|first|last)\b.{0,40}\b(?:we(?:'ve|’ve| have|'d| had)|i(?:'ve|’ve| have|'d| had)?)\s+(?:been\s+|ever\s+|first\s+|last\s+)?(?:talk(?:ed|ing)|discuss(?:ed|ing)|cover(?:ed|ing)|ask(?:ed|ing)|chatt(?:ed|ing)|mention(?:ed)?)\b|\bwhen did (?:i|we) (?:first|last)\b|\b(?:find|open|search|look (?:up|for)|pull up)\b.{0,30}\b(?:chats?|conversations?|discussions?)\b.{0,20}\b(?:where|when|about|from|with|on)\b|\b(?:from|in) our \w+(?: \w+)? (?:session|chat|conversation|discussion)\b/i],
  ["refers to what the assistant did before", YOU_DID],
  ["refers to an earlier answer or chat", new RegExp(`\\byour\\s+${PAST_POINTER}\\s+\\w+|\\b(?:one|some|any|all|most) of your\\s+${OUR_OUTPUT}\\b|\\b${DAY_NAME}(?:'s|\u2019s)\\s+(?:\\w+\\s+)?${OUR_OUTPUT}\\b|\\b(?:per|in|from|check|through|search|read)\\s+(?:our|your|my|the|past|old)\\s+(?:\\w+\\s+)?(?:chats?|conversations?|notes|history)\\b|\\bof yours\\b`, "i")],
  ["asks what came up in a period", /^\s*(?:please |can you |could you )?(?:recap|sum up|summari[sz]e)\b.{0,40}\b(?:yesterday|today|week|month|chats?|conversations?|discussions?|we|\w+day)\b|^\s*(?:what|which) (?:topics?|things?|came up)\b.{0,30}\b(?:from|on|in|between|last|yesterday|during)\b|^\s*topics? (?:from|on|in|between|of)\b.{0,20}\b(?:\d|yesterday|last|this|\w+day)/i],
  ["continues shared work", /\b(?:where (?:had|have|did|were) we\b|(?:we|i) (?:were|was|are|'re) (?:in the middle|halfway|partway)|weren'?t we\b|(?:ok(?:ay)?|so|right|now|alright)[, ]+(?:so )?back to (?:the|my|our)\b|how long have we\b|(?:from )?before we \w+)/i],
  // Hindi (both scripts), Spanish, German, French.
  ["Hindi: what I asked / we discussed", /(?:मैंने|मैने|हमने|आपने|तुमने).{0,60}(?:पूछ|बता|कह|बात|सुझा|चर्चा|दिया|दी थी|लिख)|पिछली (?:बार|चैट|बातचीत)|याद है|\b(?:maine|humne|hamne|aapne|apne|tumne)\b.{0,60}\b(?:likhwa\w*|banwa\w*|puc?ch?h?a|poocha|pooch[ai]|bata?ya|kaha|baat|bola|suggest|discuss|diya|likha)\b|\b(?:yaad hai|pichh?li (?:baar|chat))\b/iu],
  ["Spanish: what I asked / we discussed", /\bte (?:pregunté|pregunte|dije|conté|comenté|mencioné|pedí)\b|\bme (?:dijiste|recomendaste|sugeriste|diste|contaste|explicaste|mencionaste|comentaste)\b|\b(?:hablamos|comentamos|discutimos|comparamos|quedamos|acordamos|decidimos|elegimos)\b|\b(?:la )?última vez que (?:hablamos|te)\b|\b(?:recuerdas|te acuerdas)\b|\bqué te\b.*\b(?:ayer|semana pasada)\b/iu],
  ["German: what I asked / we discussed", /\bich (?:dich|dir)\b.{0,60}\b(?:gefragt|gesagt|erzählt|genannt|gebeten)|\b(?:hast du|du hast|du) (?:mir|uns)?\b.{0,60}\b(?:gesagt|empfohlen|vorgeschlagen|genannt|gegeben|erklärt|geschrieben)|\b(?:haben wir|wir haben|wir)\b.{0,60}\b(?:besprochen|geredet|gesprochen|verglichen|diskutiert|entschieden|ausgesucht)|\b(?:erinnerst du dich|weißt du noch|habe ich (?:dich|dir))\b/iu],
  ["French: what I asked / we discussed", /\bje t(?:'|’)(?:ai|avais) (?:demandé|dit|parlé|raconté|posé)|\b(?:tu m(?:'|’)(?:as|avais)|m(?:'|’)as-tu|tu nous as) (?:dit|conseillé|recommandé|proposé|donné|suggéré|expliqué|parlé)|\b(?:on|nous) (?:a|avait|avons|avions) (?:parlé|discuté|comparé|choisi|décidé|évoqué|vu)|\b(?:te souviens|tu te rappelles|la dernière (?:fois|conversation))/iu],
];

/** Questions about the user's own facts: answered from what they told us, never guessed. */
const PERSONAL_QUESTION =
  /\bmy\s+(?:favou?rite|fav|name|birthday|age|email|phone|address|job|city|hobb|colou?r|food|pet|wife|husband|partner|friend|dog|cat|son|daughter|kid|sister|brother|mom|mum|dad|boss|manager|team|usual|preferred|allerg|size|budget|goal|diet|car|anniversary|company|startup|project)|\bwhat(?:'?s| is| are| was| were)\s+my\b|\bdo you (?:know|remember)\s+(?:my|me|what i|where i|who i|if i)|\bwhere do i (?:live|work)\b|\bwhat do i (?:do for|like|prefer|drive)\b|\bam i (?:allergic|vegetarian|vegan)\b|मेरा .{1,30}(?:क्या|कौन)|मेरी .{1,30}(?:क्या|कौन)|\bmi .{2,30} (?:favorit[oa]|preferid[oa])\b|\bmein(?:e|en)? lieblings/iu;
const IS_QUESTION = /[?？]\s*$|^\s*(?:and |so |hey |ok |btw )*(?:what|whats|who|whos|when|where|which|how|do|does|did|is|are|am|can|could|tell|remind|give|show|कौन|क्या|cuál|cual|qué|wie|was|welche|quel|quelle)\b/iu;
/** "Who's my dentist?", "what's on my reading list": asks for a stored fact, whatever the fact is. */
const PERSONAL_LOOKUP =
  /^\s*(?:(?:hey|ok|so|and|btw|check your notes)[, ]+)*(?:what|who|when|where|which)(?:'?s|’s|\s+is|\s+are)\s+(?:(?:on|in|at|the|name|of)\s+){0,3}my\s+(?:\w+\s*){1,5}\??$|\byou (?:know|have|got) (?:my|it|that) (?:\w+|right)|\bcheck your notes\b/i;
/** "my" things that live on the user's machine or in the message, not in memory. */
const NOT_PERSONAL_FACT = /\bmy (?:ip|screen|browser|code|function|query|regex|script|essay|text|sentence|resume|cv|file|computer|wifi|internet|next step|options|rights|chances)\b/i;

/** A past reference that might or might not mean our chats. Looked up quietly; shown only on a confident match. */
const RECALL_WEAK: [string, RegExp][] = [
  ["mentions something the user and the assistant may have done", new RegExp(`\\b(?:we|i)(?:'d|'ve|\u2019d|\u2019ve| had| have)?\\s+(?:already\\s+|just\\s+|even\\s+)?${PAST_VERB}\\b.*\\?|\\b(?:that|the|which|what)\\s+(?:[\\w&'-]+\\s+){0,4}(?:we|i)\\s+(?:had\\s+|was\\s+|were\\s+)?(?:${PAST_VERB}|\\w+ing)\\b`, "i")],
  ["asks about a past detail or for it again", /\b(?:was|were) (?:it|that|they)\s*\??\s*$|^(?!.*\bcan'?t\b).{8,}\bagain\s*[.?!]*$/i],
  ["points at something from the other day", /\bthe other (?:day|week|night)\b|\bsame \w+(?: \w+)? as (?:my|our|last|before)\b/i],
  ["asks how something the user took part in went", /\b(?:how|what|which|when|where|why|who|did|had|have)\b.{0,60}\b(?:did|had|have|was|were|am)\s+(?:i|we)\b|\b(?:did|had|was|were)\s+(?:i|we)\b/i],
  ["points at something only the two of us would know", /\b(?:what|which|who|where|when)\s*(?:was|were)\s+(?:the|that|those|my|our|your)\b|\b(?:that|those)\s+(?:\w+\s+){1,5}(?:we|i|you|u)\b|\b(?:did|were|was|have|had)\s+(?:you|u)\b/i],
  ["asks for something from before", /\b(?:send|show|give|find|share|pull up|bring up|dig up)\b.{0,60}\b(?:again|once more|from before|back|chat|conversation)\b|\b(?:do|can|any chance|would) (?:you|u) (?:still )?have\b/i],
  ["points at an unnamed earlier thing", /\b(?:that|those|the) (?:\w+ ){1,5}(?:from|on) (?:yesterday|last (?:week|month|time|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|the other day|before|earlier|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i],
  ["points at an earlier list or plan", /\b(?:that|those) (?:\w+ ){0,3}(?:list|plan|idea|recipe|options?|tools?|names?|book|link|itinerary|draft|script|template|comparison|shortlist)\b(?! (?:of|for) (?:the|all))/i],
  ["says it was asked or told before", /\bi (?:asked|told|mentioned|said)\b|\b(?:asked|discussed|shortlisted|told you)\b.{0,40}\b(?:before|earlier|previously|again)\b/i],
];

/** Re-doing the last answer ("say that again in Spanish", "try again") is about this chat, not an earlier one. */
/** The user hands over words to write, translate or say to somebody: any "we discussed" in them is content. */
const WORDS_FOR_OTHERS =
  /^(?:please |pls |can you |could you )*(?:rewrite|rephrase|translate|proofread|add|write|draft|reply|say|fix|correct|make|turn|change)\b.{0,60}(?:[:"“'‘]|\b(?:line|sentence|email|mail|message|note|paragraph|reply|letter|saying)\b)|\bhow (?:do|can|should|would) i (?:tell|say|ask|word|phrase|explain)\b|\b(?:wie sage ich|cómo (?:digo|se dice)|comment (?:dire|dit-on))\b|(?:कैसे कह|kaise kah)/iu;
const REDO_LAST = /^(?:please |pls |can you |could you |ok |no )*(?:say|try|do|explain|repeat|write|run|check|translate|read|show|generate|rewrite|answer)\s+(?:that|this|it|me)?\s*(?:\w+\s+){0,2}again\b/i;
const EDIT_LAST = /^(?:(?:please|pls|ok|no|now|a bit|much|make it|make that)[, ]+)*(?:shorter|longer|simpler|shorten|expand|simplify|too long|less \w+|more \w+)\b/i;
/** Somebody else is the speaker or the listener ("I told my boss", "you said" inside a quote). */
const QUOTED = /"[^"]{0,2000}"|“[^”]{0,2000}”|```[\s\S]*?(?:```|$)|^>.*$/gm;
/** An explicit pointer outside this chat: keeps "you said ..." a recall even when a chat is already open. */
const OTHER_TIME =
  /\b(?:yesterday|last (?:time|night|week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|ago|the other day|on (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|other (?:chat|conversation)|(?:previous|past|last|old) (?:chat|conversation|session|discussion)|back in|\d{1,2}(?:st|nd|rd|th)? (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w* \d{1,2})\b|\b(?:this|in) (?:january|february|march|april|june|july|august|september|october|november|december)\b/i;

export type RecallDecision = {
  /**
   * "history": the user refers to earlier conversations: look them up and say so when nothing is found.
   * "personal": a question about the user: look through what they told us; stay quiet when nothing is found.
   * "maybe":    ambiguous: use a match only when it is a confident one; stay quiet otherwise.
   * "none":     do not touch memory.
   */
  mode: "history" | "personal" | "maybe" | "none";
  confidence: number;
  reason: string;
};

export function decideRecall(message: string, ctx: { hasHistory?: boolean } = {}): RecallDecision {
  const none = (reason: string): RecallDecision => ({ mode: "none", confidence: 0, reason });
  const m = message.replace(QUOTED, " ").trim();
  if (!m) return none("empty or quoted text only");
  if (isGreeting(m)) return none("greeting");
  // Pasted material: only the user's own words around it can be a recall request.
  const own = m.length > 600 ? `${m.slice(0, 250)}\n${m.slice(-250)}` : m;
  if (WORDS_FOR_OTHERS.test(own)) return none("asks for wording to use with somebody else");
  if (REDO_LAST.test(own)) return none("asks to redo the last answer");
  const strong = RECALL_STRONG.find(([, re]) => re.test(own));
  if (isSaveOrForget(own) && !/\?\s*$/.test(own)) return none("asks to save or forget something");
  // "Shorter please, and drop the bit you said about pricing": edits the reply above.
  if (EDIT_LAST.test(own)) return none("asks to change the last answer");
  if (strong) {
    // Inside an open chat, "you said X" without a time means the messages above, which the model already has.
    if (ctx.hasHistory && !OTHER_TIME.test(own) && /assistant told|discussed together|told the assistant/.test(strong[0])) {
      return { mode: "maybe", confidence: 0.5, reason: `${strong[0]}, probably in this chat` };
    }
    return { mode: "history", confidence: 0.9, reason: strong[0] };
  }
  if ((PERSONAL_LOOKUP.test(own) || (PERSONAL_QUESTION.test(own) && IS_QUESTION.test(own))) && !NOT_PERSONAL_FACT.test(own) && !TASK_RE.test(own)) {
    return { mode: "personal", confidence: 0.75, reason: "question about the user" };
  }
  const weak = RECALL_WEAK.find(([, re]) => re.test(own));
  if (weak && !TASK_RE.test(own)) return { mode: "maybe", confidence: 0.4, reason: weak[0] };
  return none("no reference to an earlier conversation");
}

/** Asks about the earlier conversation or about the user themselves: answered from chat memory. */
export function isMemoryRequest(message: string): boolean {
  const { mode } = decideRecall(message);
  return mode === "history" || mode === "personal";
}

/** "2026-11-24 + 90 days", "30 days after 1 March 2026": a year in the text is an operand, not a freshness cue. */
const DATE_ARITHMETIC =
  /\d{4}-\d{2}-\d{2}\s*[+-]\s*\d+\s*(?:day|week|month|year)s?\b|\b\d+\s*(?:day|week|month|year)s?\s+(?:after|before|from)\b[^?]*\b\d{4}\b|\b(?:days|weeks|months|years)\s+(?:between|from|until|since)\b[^?]*\b\d{4}\b/i;

/** Pasted content (long text, code fences) is material to work on, not a question about the world. */
const PASTED_CHARS = 600;

/** The user talks about their own day ("I had a fight with my sister yesterday"): nothing to look up on the web. */
const OWN_LIFE = /^(?:i|i'm|im|my|we)\b(?!.*\b(?:latest|news|prices?|current)\b)/i;

/**
 * Must the first step be a web search? Only for requests clearly about things that change. The model can still search
 * whenever it decides to. `hasMemory`: a genuine recall request was answered from memory.
 */
export function needsFreshData(message: string, hasAttachments: boolean, hasMemory: boolean): boolean {
  const m = message.trim();
  if (hasAttachments || hasMemory || m.length < 3) return false;
  if (m.length > PASTED_CHARS || m.includes("```")) return false;
  if (isGreeting(m) || referencesAttachment(m)) return false;
  if (isMemoryRequest(m) || isSaveOrForget(m) || REDO_LAST.test(m) || EDIT_LAST.test(m)) return false;
  if (TASK_RE.test(m) || WORDS_FOR_OTHERS.test(m) || OWN_LIFE.test(m) || TIMELESS.test(m)) return false;
  // Currency conversion and weather have dedicated tools (convert_currency, get_weather): don't force a web search.
  if (CURRENCY_CONVERSION.test(m) || WEATHER_QUESTION.test(m)) return false;
  if (isCalculation(m) || isDateTimeQuestion(m) || DATE_ARITHMETIC.test(m)) return false;
  if (FRESH_DAY.test(m) && (IS_QUESTION.test(m) || m.split(/\s+/).length <= 6) && !/\b(?:was|is) (?:so|such|really|very)\b/i.test(m)) return true;
  return [FRESH_CUE, FRESH_EVENT, FRESH_STATE, FRESH_ACTOR, FRESH_CHANGE, FRESH_MARKET, FRESH_RESULT, FRESH_CUE_INTL].some((re) => re.test(m));
}

/** A usable search query from a chatty question: drop repeated punctuation, cap the length. */
export function searchQueryFrom(message: string): string {
  const q = message.replace(/[?!.]{2,}/g, " ").replace(/[?!]+$/g, "").replace(/\s+/g, " ").trim();
  return q.split(" ").slice(0, 14).join(" ");
}

// ── The combined decision ───────────────────────────────────────────────────
export type Intent =
  | "greeting" | "save_memory" | "recall" | "personal" | "attachment" | "calculation" | "datetime"
  | "weather" | "currency" | "fresh_fact" | "task" | "general";

export type RequestPlan = {
  intent: Intent;
  recall: RecallDecision;
  freshSearch: boolean;
  complexity: "trivial" | "simple" | "complex";
  /** The separate asks of a multi-part request (2 or more), else empty. */
  parts: string[];
};

/** Numbered/bulleted asks or several questions in one message. */
export function splitParts(message: string): string[] {
  const m = message.trim();
  if (m.length > 2000 || m.includes("```")) return [];
  const listed = [...m.matchAll(/^\s*(?:\d{1,2}[.)]|[-*•])\s+(.{4,300})$/gm)].map((x) => x[1]!.trim());
  if (listed.length >= 2) return listed.slice(0, 8);
  const questions = m.match(/[^.?!\n]{8,300}\?/g)?.map((q) => q.trim()) ?? [];
  return questions.length >= 2 ? questions.slice(0, 8) : [];
}

export function planRequest(message: string, ctx: { hasAttachments?: boolean; hasHistory?: boolean } = {}): RequestPlan {
  const recall = decideRecall(message, ctx);
  const freshSearch = needsFreshData(message, !!ctx.hasAttachments, false);
  const parts = splitParts(message);
  const intent: Intent = isGreeting(message)
    ? "greeting"
    : recall.mode === "history"
      ? "recall"
      : isSaveOrForget(message)
        ? "save_memory"
        : recall.mode === "personal"
          ? "personal"
          : ctx.hasAttachments || referencesAttachment(message)
            ? "attachment"
            : isCalculation(message)
              ? "calculation"
              : isDateTimeQuestion(message)
                ? "datetime"
                : WEATHER_QUESTION.test(message)
                  ? "weather"
                  : CURRENCY_CONVERSION.test(message)
                    ? "currency"
                    : freshSearch
                      ? "fresh_fact"
                      : TASK_RE.test(message)
                        ? "task"
                        : "general";
  const complexity =
    intent === "greeting" && !ctx.hasHistory
      ? "trivial"
      : parts.length >= 3 || /\b(?:compare|comparison|research|in[- ]depth|step by step|pros and cons|analy[sz]e|each of (?:them|these|those)|all of (?:them|these|those))\b/i.test(message)
        ? "complex"
        : "simple";
  return { intent, recall, freshSearch, complexity, parts };
}
