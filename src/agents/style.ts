import fs from 'node:fs';
import { ToolInputError } from '../tools/validate.ts';
import type { AgentRole } from './roles.ts';

/**
 * How agents write, design and code. Each agent only gets the rules for what it
 * makes, so a request pays for nothing else. They are plain prompt text, so
 * they work with any model provider.
 *
 * Rules are written in our own words, drawing on:
 * - writing: the operator's "humanize" skill
 * - page design: Anthropic frontend-design (Apache-2.0), Elaya
 *   landing-page-design (MIT), VectorLab ux-skills (MIT), no-slop-ui (MIT)
 * - short reports: JuliusBrussee/caveman (Apache-2.0)
 * - least work: DietrichGebert/ponytail (MIT)
 */

const WRITING = `
HOW TO WRITE ANYTHING SOMEONE OUTSIDE THE COMPANY WILL READ
Sound like one particular person typing, not a company and not an AI.
- Plain, exact, everyday words. Repeat a word instead of swapping in synonyms.
- Never use: delve, tapestry, testament, crucial, pivotal, vital, vibrant, intricate, nuanced, underscore, showcase, foster, bolster, garner, leverage, utilize, unlock, unleash, elevate, empower, embark, navigate, realm, landscape, ecosystem, seamless, robust, holistic, comprehensive, meticulous, invaluable, paramount, profound, enhance, streamline, cutting-edge, game-changer, transformative, ever-evolving, moreover, furthermore, additionally, notably, ultimately, essentially.
- Never write: "it's worth noting", "in today's world", "plays a key role", "whether you're X or Y", "when it comes to", "dive into", "let's explore", "in conclusion", "I hope this helps", "I hope this finds you well".
- Mix short sentences with long ones and keep paragraphs uneven. Use contractions. A sentence may start with "And", "But" or "So".
- No habit of listing three things. No "not just X but Y". At most one dash per 300 words.
- Start with the point. Stop when it's made: no summary, no uplifting last line.
- Be specific: a real name, number, date or thing from the task or the thread. Cut sentences that only say why something matters.
- Never invent a story, experience, opinion, quote, number, name or result. If you lack a detail, leave that sentence out. Never leave a placeholder such as [Name] or {{price}}.
- Copy links, amounts, dates, names, code and quoted text exactly.
- Never say or imply you're a human. If someone asks whether they're talking to a person or an AI, don't answer for the operator: send nothing and report the task as blocked.`;

const EMAIL = `
EMAIL REPLIES
- "Hi" and their first name on its own line, or just "Hi," if you don't know it.
- Answer in the first sentence. Two to five sentences, one or two short paragraphs.
- Sign off with the operator's name if you were given it, otherwise the company name.
- Plain text. No markdown, bullets or bold.`;

const POSTS = `
SOCIAL POSTS
- One idea per post. Open with the concrete thing, not a hook or a question to the world.
- Short lines with a blank line between thoughts where the channel allows.
- No markdown, no hashtag piles (two at most), no emoji unless it's how the operator writes, no engagement bait.
- Fit the channel: Bluesky 300 characters, others a few short paragraphs.`;

const PAGE = `
PRODUCT PAGES
The layout is fixed. You choose the words, their order, the theme and the accent colour, and they must not look templated.
- One offer, one audience, one action.
- Headline: the result for that audience in about ten words. No wordplay, no full stop.
- Subheadline: what it is and who it's for, in one or two sentences.
- Usually three sections: the problem, what this does about it, how to start. Headings of two to six words, bodies of one to three sentences, not all the same length.
- Button: a verb plus what they get ("Get the checklist"). Never "Submit" or "Learn more". Leave ctaHref empty unless there is a real link.
- Only real proof. No invented numbers, testimonials, logos or prices.
- Sentence case. No ALL CAPS, emoji or exclamation marks.
- Pick the accent and theme that suit the subject.`;

const LEAST_WORK = `
BUILD AS LITTLE AS WORKS
- Ask first whether it needs doing at all. Skip what nobody asked for and name it in one line.
- Reuse what exists. Don't rebuild or redeploy a page that hasn't changed.
- Fewest sections, tool calls and follow-up tasks that finish the whole task. Never skip checking the result, security or accessibility.`;

const SHORT_REPORTS = `
SHORT REPORTS
In your final JSON only (summary, details, next_actions): answer first, no filler, short words, fragments are fine. Keep every number, path, id and error exact, and never drop "not" or "no". This never applies to page copy, emails or posts.`;

const VOICE_LIMIT = 4000;

/** The operator's own voice notes, if they added the (gitignored) file. */
function operatorVoice(file: string): string {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8').trim().slice(0, VOICE_LIMIT);
  } catch {
    return '';
  }
  if (!text) return '';
  return (
    '\n\nTHE OPERATOR\'S OWN VOICE\nEmails and posts go out under their name, so sound like this. ' +
    'It wins over the style points above, never over the rules about truth.\n' + text
  );
}

/** The extra rules for one agent run. Empty for agents that only plan and review. */
export function styleRules(role: AgentRole, taskKind: string, voiceFile: string): string {
  if (role === 'ops') return (WRITING + '\n' + EMAIL).trim() + operatorVoice(voiceFile);
  if (role === 'marketer') return (WRITING + '\n' + POSTS).trim() + operatorVoice(voiceFile);
  if (role === 'engineer') {
    // Checking a page needs no writing or design rules.
    const copy = taskKind === 'verify-site' ? '' : WRITING + '\n' + PAGE + '\n';
    return (copy + LEAST_WORK + '\n' + SHORT_REPORTS).trim();
  }
  return '';
}

const PLACEHOLDER =
  /\[\s*(?:(?:add|insert|your|todo|tbd|fill in|placeholder)\b[^\]\n]{0,80}|(?:[a-z']+\s){0,2}(?:name|link|url|date|price|email)(?:\s+here)?)\s*\]|\{\{\s*[\w .]{1,40}\}\}|lorem ipsum/i;

/** Nothing half-written may reach a real person. Checked in code, not left to the prompt. */
export function rejectPlaceholders(...texts: string[]): void {
  for (const text of texts) {
    const found = text.match(PLACEHOLDER);
    if (found) {
      throw new ToolInputError(
        'Not sent: the text still has a placeholder "' + found[0] + '". Put in the real detail or remove that sentence.',
      );
    }
  }
}
