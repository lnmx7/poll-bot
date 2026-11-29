require('./env'); // يقرأ .env
const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits, Options, MessageFlags } = require('discord.js');

/* تقليل استهلاك الذاكرة: ما نخزّن إلا اللي يحتاجه البوت فعلاً */
const LEAN = {
  makeCache: Options.cacheWithLimits({ MessageManager: 0, GuildEmojiManager: 0, GuildStickerManager: 0, StageInstanceManager: 0, GuildScheduledEventManager: 0, GuildInviteManager: 0, GuildBanManager: 0, PresenceManager: 0, ReactionManager: 0, ReactionUserManager: 0, GuildMemberManager: { maxSize: 100, keepOverLimit: m => m.id === m.client.user?.id } }),
  sweepers: { users: { interval: 3600, filter: () => u => u.id !== u.client.user?.id } },
};

const fs = require('fs');

/* حفظ مؤجّل وآمن: يجمّع الكتابات (مرة كل 3 ثواني كحد أقصى) بدل إعادة كتابة الملف كاملاً مع كل حدث، ويحفظ فوراً عند الإغلاق */
const saveLater = (() => {
  const timers = new Map(), pend = new Map();
  const flush = f => { const g = pend.get(f); if (!g) return; pend.delete(f); try { fs.writeFileSync(f + '.tmp', JSON.stringify(g())); fs.renameSync(f + '.tmp', f); } catch (e) { console.error('save failed:', e.message); } };
  process.on('exit', () => { for (const f of [...pend.keys()]) flush(f); });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
  return (f, get, ms = 3000) => { pend.set(f, get); if (!timers.has(f)) timers.set(f, setTimeout(() => { timers.delete(f); flush(f); }, ms).unref()); };
})();

const DB = 'polls.json';
const db = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : {};
const save = () => saveLater(DB, () => db);
const client = new Client({ ...LEAN, intents: [GatewayIntentBits.Guilds] });
const NOMENTION = { parse: [] };

const cmds = [
  new SlashCommandBuilder().setName('poll').setDescription('أنشئ استطلاع رأي بالأزرار').setDMPermission(false)
    .addStringOption(o => o.setName('question').setDescription('السؤال').setMaxLength(200).setRequired(true))
    .addStringOption(o => o.setName('options').setDescription('الخيارات مفصولة بـ | (من 2 إلى 5) مثال: نعم | لا | ربما').setRequired(true))
    .addIntegerOption(o => o.setName('minutes').setDescription('مدة الاستطلاع بالدقائق (اختياري، أقصاها 7 أيام)').setMinValue(1).setMaxValue(10080)),
  new SlashCommandBuilder().setName('pollend').setDescription('أنهِ استطلاعًا قبل وقته').setDMPermission(false)
    .addStringOption(o => o.setName('id').setDescription('رقم رسالة الاستطلاع').setRequired(true)),
];

function view(p, closed) {
  const votes = Object.values(p.votes), total = votes.length;
  const e = new EmbedBuilder().setTitle('📊 ' + p.q).setColor(closed ? 0x808080 : 0x5865f2)
    .setDescription(p.opts.map((o, i) => {
      const c = votes.filter(v => v === i).length, pc = total ? Math.round(c / total * 100) : 0, f = Math.round(pc / 10);
      return `**${i + 1}. ${o}**\n${'█'.repeat(f)}${'░'.repeat(10 - f)} ${pc}% (${c})`;
    }).join('\n\n') + (!closed && p.end ? `\n\n⏳ ينتهي <t:${Math.floor(p.end / 1000)}:R>` : ''))
    .setFooter({ text: `${total} صوت${closed ? ' • انتهى الاستطلاع' : ''}` });
  const rows = closed ? [] : [new ActionRowBuilder().addComponents(p.opts.map((o, i) => new ButtonBuilder().setCustomId('poll:' + i).setLabel(`${i + 1}`).setStyle(ButtonStyle.Primary)))];
  return { embeds: [e], components: rows, allowedMentions: NOMENTION };
}

async function finish(id) {
  const p = db[id]; if (!p || p.closed) return;
  p.closed = true; p.closedAt = Date.now(); save();
  try {
    const ch = await client.channels.fetch(p.channel), m = await ch.messages.fetch(id);
    await m.edit(view(p, true));
  } catch (e) { console.log('finish error:', e.message); }
}
const schedule = id => { const p = db[id]; if (p && p.end && !p.closed) setTimeout(() => finish(id), Math.max(0, p.end - Date.now())); };

client.on('interactionCreate', async i => {
  if (i.isChatInputCommand() && i.commandName === 'poll') {
    const opts = [...new Set(i.options.getString('options').split('|').map(s => s.trim()).filter(Boolean))];
    if (opts.length < 2 || opts.length > 5 || opts.some(o => o.length > 80)) return i.reply({ content: 'اكتب من 2 إلى 5 خيارات مختلفة مفصولة بـ | (كل خيار أقصاه 80 حرف)', flags: MessageFlags.Ephemeral });
    const min = i.options.getInteger('minutes');
    const p = { q: i.options.getString('question'), opts, votes: {}, owner: i.user.id, channel: i.channelId, end: min ? Date.now() + min * 60000 : 0, closed: false };
    await i.reply(view(p)); const msg = await i.fetchReply();
    db[msg.id] = p; save(); schedule(msg.id);
  } else if (i.isChatInputCommand() && i.commandName === 'pollend') {
    const id = i.options.getString('id').trim(), p = db[id];
    if (!p || p.closed) return i.reply({ content: 'ما لقيت استطلاع مفتوح بهذا الرقم', flags: MessageFlags.Ephemeral });
    if (p.owner !== i.user.id && !i.memberPermissions.has(PermissionFlagsBits.ManageMessages)) return i.reply({ content: 'فقط صاحب الاستطلاع أو من يملك إدارة الرسائل', flags: MessageFlags.Ephemeral });
    await finish(id); i.reply({ content: '✅ تم إنهاء الاستطلاع', flags: MessageFlags.Ephemeral });
  } else if (i.isButton() && i.customId.startsWith('poll:')) {
    const p = db[i.message.id];
    if (!p || p.closed) return i.reply({ content: 'هذا الاستطلاع انتهى', flags: MessageFlags.Ephemeral });
    const idx = +i.customId.slice(5);
    if (p.votes[i.user.id] === idx) delete p.votes[i.user.id]; else p.votes[i.user.id] = idx; /* ضغطة ثانية على نفس الخيار تسحب صوتك */
    save(); i.update(view(p));
  }
});

client.once('ready', async () => {
  await new REST().setToken(process.env.DISCORD_TOKEN).put(Routes.applicationCommands(client.user.id), { body: cmds.map(c => c.toJSON()) });
  for (const [id, p] of Object.entries(db)) if (p.closed && Date.now() - (p.closedAt || 0) > 3 * 864e5) delete db[id]; /* حذف الاستطلاعات المنتهية القديمة */
  save(); Object.keys(db).forEach(schedule);
  console.log('Ready:', client.user.tag);
});
client.login(process.env.DISCORD_TOKEN);
