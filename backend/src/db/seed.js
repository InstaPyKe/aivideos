import { hashPassword, randomId } from '../utils/crypto.js';

export const DEFAULT_CATEGORIES = [
  { slug: 'entertainment', name: 'Entertainment', description: 'Movies, music, pop culture, viral clips', sortOrder: 1 },
  { slug: 'sports', name: 'Sports', description: 'Highlights, analysis, athlete clips', sortOrder: 2 },
  { slug: 'celebrity-news', name: 'Celebrity news', description: 'Entertainment & celebrity updates', sortOrder: 3 },
  { slug: 'interviews', name: 'Interviews', description: 'Podcasts, press clips, talks', sortOrder: 4 },
  { slug: 'comedy', name: 'Comedy', description: 'Stand-up, sketches, humorous commentary', sortOrder: 5 },
  { slug: 'technology', name: 'Technology', description: 'AI, gadgets, software, science', sortOrder: 6 },
  { slug: 'education', name: 'Education', description: 'Explainers, tutorials, quick facts', sortOrder: 7 },
  { slug: 'lifestyle', name: 'Lifestyle', description: 'Travel, food, wellness, design', sortOrder: 8 },
  { slug: 'motivation', name: 'Motivation', description: 'Mindset, productivity, inspiring stories', sortOrder: 9 },
  { slug: 'trending-discussions', name: 'Trending discussions', description: 'Current conversations and commentary', sortOrder: 10 },
];

export const DEFAULT_SETTINGS = [
  {
    key: 'discovery_scheduler',
    value: {
      enabled: false,
      intervalMinutes: 60,
      videosPerCycle: 20,
      defaultLanguage: 'en',
      minDurationSec: 10,
      maxDurationSec: 40,
      lastScheduledRunAt: null,
    },
    description: 'Automated short comedy video discovery scheduler (10s–40s vertical)',
  },
  {
    key: 'ai_config',
    value: {
      provider: 'none',
      model: 'gpt-4o-mini',
      baseUrl: 'https://api.openai.com/v1',
      enableAutoSummary: true,
      enableSensitiveFlagging: true,
    },
    description: 'Optional AI content intelligence and caption generation settings',
  },
  {
    key: 'download_policy',
    value: {
      maxFileSizeMb: 250,
      expiryHours: 0, // 0 = keep downloaded videos in local downloads/ folder permanently
    },
    description: 'Local video download limits and retention',
  },
];

export const DEFAULT_KEYWORDS = [
  { keyword: 'funny comedy skit', topic: 'Comedy Skits', categorySlug: 'comedy', language: 'en', priority: 9 },
  { keyword: 'funny prank laugh', topic: 'Funny Pranks', categorySlug: 'comedy', language: 'en', priority: 8 },
  { keyword: 'hilarious comedy short', topic: 'Funny Shorts', categorySlug: 'comedy', language: 'en', priority: 7 },
];

export async function seedDatabase(db, config = null) {
  for (const cat of DEFAULT_CATEGORIES) {
    await db.run(
      `INSERT OR IGNORE INTO categories (id, slug, name, description, is_active, sort_order)
       VALUES (?, ?, ?, ?, 1, ?)`,
      [`cat_${cat.slug}`, cat.slug, cat.name, cat.description, cat.sortOrder],
    );
  }

  for (const setting of DEFAULT_SETTINGS) {
    let val = setting.value;
    if (setting.key === 'ai_config' && config?.ai) {
      val = {
        ...val,
        provider: config.ai.provider || 'none',
        model: config.ai.provider === 'gemini' ? config.ai.geminiModel : config.ai.openaiModel,
        baseUrl: config.ai.openaiBaseUrl,
      };
    }
    await db.run(
      `INSERT OR IGNORE INTO system_settings (key, value_json, description) VALUES (?, ?, ?)`,
      [setting.key, JSON.stringify(val), setting.description],
    );
  }

  const kwCount = await db.get('SELECT COUNT(*) AS count FROM discovery_keywords');
  if (!kwCount || Number(kwCount.count) === 0) {
    for (const kw of DEFAULT_KEYWORDS) {
      await db.run(
        `INSERT INTO discovery_keywords (id, keyword, topic, category_id, language, is_active, priority)
         VALUES (?, ?, ?, ?, ?, 1, ?)`,
        [randomId('kw'), kw.keyword, kw.topic, `cat_${kw.categorySlug}`, kw.language, kw.priority],
      );
    }
  }

  const userCount = await db.get('SELECT COUNT(*) AS count FROM users');
  if ((!userCount || Number(userCount.count) === 0) && config?.bootstrapAdmin?.email && config?.bootstrapAdmin?.password) {
    const email = config.bootstrapAdmin.email.trim().toLowerCase();
    const username = (config.bootstrapAdmin.username || email.split('@')[0]).trim();
    const { hash, salt } = await hashPassword(config.bootstrapAdmin.password);
    const userId = randomId('usr');
    await db.run(
      `INSERT INTO users (id, email, username, password_hash, password_salt, role, is_active)
       VALUES (?, ?, ?, ?, ?, 'admin', 1)`,
      [userId, email, username, hash, salt],
    );
    await db.run(`INSERT OR IGNORE INTO user_preferences (id, user_id) VALUES (?, ?)`, [randomId('pref'), userId]);
  }
}
