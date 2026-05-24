const TelegramBot = require('node-telegram-bot-api');
const sqlite3 = require('sqlite3').verbose();
require('dotenv').config();

// ========== КОНФИГУРАЦИЯ ==========
const config = {
    BOT_TOKEN: process.env.BOT_TOKEN || '8414818613:AAGvszaCXzK66Fzg-ePTikmvighG1amSQhA',
    SUPPORT_GROUP_ID: parseInt(process.env.SUPPORT_GROUP_ID) || -1003732231821,
    ADMIN_IDS: (process.env.ADMIN_IDS || '5948720542').split(',').map(id => parseInt(id)),
    DATABASE_PATH: process.env.DATABASE_PATH || './database.sqlite',
    MAX_MESSAGE_LENGTH: 4096,
    
    MESSAGES: {
        WELCOME: '🤖 <b>Техническая поддержка</b>\n\nПросто напишите ваше сообщение или отправьте фото с описанием проблемы.\nСпециалист свяжется с вами в ближайшее время.\n\n📌 <i>Вы можете отправлять несколько сообщений, даже до ответа агента</i>',
        TICKET_CREATED: '✉️ Ваше сообщение отправлено агентам поддержки.\n📝 Номер обращения: <b>№%d</b>\nОжидайте ответа специалиста.',
        TICKET_IN_PROGRESS: '🔔 Вашему обращению №%d присвоен статус «<b>В обработке</b>».\nСпециалист %s скоро ответит вам.',
        TICKET_CLOSED: '🔔 Вашему обращению №%d присвоен статус «<b>Закрыто</b>».\n\n🙏 Пожалуйста, оцените работу агента %s:',
        ALREADY_ACTIVE: '⚠️ У вас уже есть активное обращение №%d. Дождитесь его закрытия.',
        MSG_SENT: '✅ Ваше сообщение отправлено агенту поддержки.',
        RATING_THANKS: '⭐️ Спасибо за вашу оценку (%d/5)!',
        AGENT_MSG_PREFIX: '👨‍💻 <b>Агент поддержки:</b> %s\n\n%s',
        USER_MSG_PREFIX: '💬 <b>Новое сообщение от пользователя</b>\n🎫 Тикет №%d\n👤 %s (ID: %d)\n\n📝 %s',
        NO_ACTIVE_TICKET: '❌ У вас нет активных обращений.\nНапишите любое сообщение, чтобы создать новое обращение.',
        HELP: '📚 <b>Доступные команды:</b>\n\n/start - Начать диалог\n/status - Статус обращения\n/close - Закрыть обращение\n/help - Справка'
    }
};

// ========== ЛОГГЕР ==========
const logger = {
    info: (msg) => console.log(`[INFO] ${new Date().toLocaleString()} - ${msg}`),
    error: (msg) => console.error(`[ERROR] ${new Date().toLocaleString()} - ${msg}`),
    warn: (msg) => console.warn(`[WARN] ${new Date().toLocaleString()} - ${msg}`)
};

// ========== БАЗА ДАННЫХ (ИСПРАВЛЕННАЯ) ==========
class Database {
    constructor() {
        this.db = null;
        this.init();
    }

    init() {
        try {
            this.db = new sqlite3.Database(config.DATABASE_PATH);
            
            const self = this;
            
            // Создаём таблицы последовательно
            this.db.serialize(() => {
                // Таблица agents
                self.db.run(`CREATE TABLE IF NOT EXISTS agents (
                    user_id INTEGER PRIMARY KEY,
                    user_name TEXT,
                    role TEXT DEFAULT 'agent',
                    total_tickets INTEGER DEFAULT 0,
                    avg_rating REAL DEFAULT 0,
                    joined_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )`);
                
                // Таблица tickets
                self.db.run(`CREATE TABLE IF NOT EXISTS tickets (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ticket_number INTEGER UNIQUE NOT NULL,
                    user_id INTEGER NOT NULL,
                    user_name TEXT,
                    username TEXT,
                    agent_id INTEGER,
                    agent_name TEXT,
                    status TEXT DEFAULT 'open',
                    rating INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    closed_at DATETIME
                )`);
                
                // Таблица messages
                self.db.run(`CREATE TABLE IF NOT EXISTS messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ticket_id INTEGER NOT NULL,
                    user_id INTEGER NOT NULL,
                    content TEXT,
                    photo_id TEXT,
                    is_from_user BOOLEAN DEFAULT 1,
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
                )`);
                
                // Индексы
                self.db.run(`CREATE INDEX IF NOT EXISTS idx_tickets_user_id ON tickets(user_id)`);
                self.db.run(`CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status)`);
                self.db.run(`CREATE INDEX IF NOT EXISTS idx_tickets_ticket_number ON tickets(ticket_number)`);
                self.db.run(`CREATE INDEX IF NOT EXISTS idx_messages_ticket_id ON messages(ticket_id)`);
            });
            
            // Добавляем админов как агентов
            setTimeout(() => {
                config.ADMIN_IDS.forEach(adminId => {
                    if (self.db) {
                        self.db.run(
                            `INSERT OR IGNORE INTO agents (user_id, user_name, role) VALUES (?, ?, 'admin')`,
                            [adminId, `Admin_${adminId}`]
                        );
                    }
                });
                logger.info('Database initialized successfully');
            }, 500);
            
        } catch (error) {
            logger.error('Database init error:', error.message);
        }
    }

    getNextTicketNumber() {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            this.db.get("SELECT MAX(ticket_number) as max_ticket FROM tickets", (err, row) => {
                if (err) reject(err);
                else resolve((row && row.max_ticket) ? row.max_ticket + 1 : 1);
            });
        });
    }

    createTicket(userId, userName, username, firstMessage, photoId = null) {
        return new Promise(async (resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            try {
                const ticketNumber = await this.getNextTicketNumber();
                const self = this;
                
                this.db.serialize(() => {
                    self.db.run('BEGIN TRANSACTION');
                    
                    self.db.run(
                        `INSERT INTO tickets (ticket_number, user_id, user_name, username, status) 
                         VALUES (?, ?, ?, ?, 'open')`,
                        [ticketNumber, userId, userName, username],
                        function(err) {
                            if (err) {
                                self.db.run('ROLLBACK');
                                reject(err);
                                return;
                            }
                            
                            const ticketId = this.lastID;
                            
                            self.db.run(
                                `INSERT INTO messages (ticket_id, user_id, content, photo_id, is_from_user) 
                                 VALUES (?, ?, ?, ?, 1)`,
                                [ticketId, userId, firstMessage, photoId],
                                function(err) {
                                    if (err) {
                                        self.db.run('ROLLBACK');
                                        reject(err);
                                        return;
                                    }
                                    
                                    self.db.run('COMMIT');
                                    resolve({ ticketId, ticketNumber });
                                }
                            );
                        }
                    );
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    getActiveTicket(userId) {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            this.db.get(
                `SELECT id, ticket_number, status, agent_id, agent_name 
                 FROM tickets 
                 WHERE user_id = ? AND status IN ('open', 'in_progress') 
                 ORDER BY created_at DESC LIMIT 1`,
                [userId],
                (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                }
            );
        });
    }

    getTicketByNumber(ticketNumber) {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            this.db.get(
                `SELECT * FROM tickets WHERE ticket_number = ?`,
                [ticketNumber],
                (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                }
            );
        });
    }

    assignAgent(ticketNumber, agentId, agentName) {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            const self = this;
            this.db.run(
                `UPDATE tickets 
                 SET agent_id = ?, agent_name = ?, status = 'in_progress' 
                 WHERE ticket_number = ? AND status = 'open'`,
                [agentId, agentName, ticketNumber],
                function(err) {
                    if (err) {
                        reject(err);
                        return;
                    }
                    if (this.changes > 0) {
                        self.db.run(
                            `UPDATE agents SET total_tickets = total_tickets + 1 WHERE user_id = ?`,
                            [agentId]
                        );
                    }
                    resolve(this.changes);
                }
            );
        });
    }

    closeTicket(ticketNumber, rating = null, reason = 'closed_by_agent') {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            this.db.run(
                `UPDATE tickets 
                 SET status = 'closed', closed_at = CURRENT_TIMESTAMP, rating = ?
                 WHERE ticket_number = ? AND status IN ('open', 'in_progress')`,
                [rating, ticketNumber],
                function(err) {
                    if (err) reject(err);
                    else resolve(this.changes);
                }
            );
        });
    }

    addMessage(ticketId, userId, content, photoId, isFromUser) {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            this.db.run(
                `INSERT INTO messages (ticket_id, user_id, content, photo_id, is_from_user) 
                 VALUES (?, ?, ?, ?, ?)`,
                [ticketId, userId, content || null, photoId || null, isFromUser ? 1 : 0],
                function(err) {
                    if (err) reject(err);
                    else resolve(this.lastID);
                }
            );
        });
    }

    getStats() {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            this.db.get(
                `SELECT 
                    COUNT(CASE WHEN status = 'open' THEN 1 END) as open_tickets,
                    COUNT(CASE WHEN status = 'in_progress' THEN 1 END) as in_progress_tickets,
                    COUNT(CASE WHEN status = 'closed' THEN 1 END) as closed_tickets,
                    AVG(rating) as avg_rating,
                    COUNT(DISTINCT agent_id) as active_agents,
                    COUNT(DISTINCT user_id) as total_users
                 FROM tickets`,
                (err, row) => {
                    if (err) reject(err);
                    else resolve(row || { open_tickets: 0, in_progress_tickets: 0, closed_tickets: 0, avg_rating: null, active_agents: 0, total_users: 0 });
                }
            );
        });
    }

    getAgentActiveTicket(agentId) {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            this.db.get(
                `SELECT ticket_number, user_id, id FROM tickets WHERE agent_id = ? AND status = 'in_progress' LIMIT 1`,
                [agentId],
                (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                }
            );
        });
    }

    getUserTickets(userId) {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            this.db.all(
                `SELECT ticket_number, status, rating, created_at, closed_at FROM tickets WHERE user_id = ? ORDER BY created_at DESC LIMIT 10`,
                [userId],
                (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                }
            );
        });
    }

    updateAgentName(userId, userName) {
        return new Promise((resolve, reject) => {
            if (!this.db) return reject(new Error('Database not initialized'));
            
            this.db.run(
                `INSERT OR REPLACE INTO agents (user_id, user_name) VALUES (?, ?)`,
                [userId, userName],
                (err) => {
                    if (err) reject(err);
                    else resolve();
                }
            );
        });
    }
}

// ========== ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ==========
const helpers = {
    escapeHtml: (text) => {
        if (!text) return '';
        return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    },
    
    truncate: (text, maxLength = config.MAX_MESSAGE_LENGTH) => {
        if (!text) return '';
        if (text.length <= maxLength) return text;
        return text.substring(0, maxLength - 3) + '...';
    },
    
    formatDate: (date) => {
        return new Date(date).toLocaleString('ru-RU', {
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit'
        });
    },
    
    getRatingKeyboard: (ticketNumber, agentId) => {
        const keyboard = [];
        for (let i = 1; i <= 5; i++) {
            keyboard.push([{ text: `${'⭐️'.repeat(i)} ${i}`, callback_data: `rate_${agentId}_${ticketNumber}_${i}` }]);
        }
        return { inline_keyboard: keyboard };
    },
    
    getTicketKeyboard: (userId, ticketNumber) => ({
        inline_keyboard: [[
            { text: '✅ Взять репорт', callback_data: `take_${userId}_${ticketNumber}` },
            { text: '🔒 Закрыть вопрос', callback_data: `close_${userId}_${ticketNumber}` }
        ]]
    }),
    
    getMainMenuKeyboard: () => {
        return {
            keyboard: [
                [{ text: '📊 Мой статус' }, { text: '❌ Закрыть обращение' }]
            ],
            resize_keyboard: true,
            one_time_keyboard: false
        };
    }
};

// ========== ИНИЦИАЛИЗАЦИЯ ==========
const db = new Database();
let bot;

try {
    bot = new TelegramBot(config.BOT_TOKEN, { 
        polling: true,
        request: {
            agentOptions: {
                keepAlive: true,
                family: 4
            }
        }
    });
} catch (error) {
    logger.error('Ошибка создания бота:', error.message);
    process.exit(1);
}

// Хранилища
const ticketMessagesInGroup = new Map();

// ========== ОБРАБОТЧИК ПОЛЬЗОВАТЕЛЕЙ ==========
async function handleUserMessage(msg) {
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    
    if (msg.chat.type !== 'private') return;
    if (msg.text && msg.text.startsWith('/')) return;
    
    const messageText = msg.text || msg.caption || '';
    const photoId = msg.photo ? msg.photo[msg.photo.length - 1].file_id : null;
    
    // Обработка кнопок меню
    if (msg.text === '📊 Мой статус') {
        await handleUserStatus(msg);
        return;
    }
    if (msg.text === '❌ Закрыть обращение') {
        await handleUserClose(msg);
        return;
    }
    
    try {
        const activeTicket = await db.getActiveTicket(userId);
        
        if (!activeTicket) {
            const userName = msg.from.first_name || 'Пользователь';
            const username = msg.from.username || '';
            
            const { ticketNumber } = await db.createTicket(userId, userName, username, messageText, photoId);
            
            await bot.sendMessage(chatId, config.MESSAGES.TICKET_CREATED.replace('%d', ticketNumber), { parse_mode: 'HTML' });
            
            const groupMessage = 
                `🆕 <b>НОВОЕ ОБРАЩЕНИЕ</b>\n\n` +
                `🎫 <b>№${ticketNumber}</b>\n` +
                `──────────────────\n` +
                `👤 Игрок: ${helpers.escapeHtml(userName)}\n` +
                `🆔 ID: <code>${userId}</code>\n` +
                `📛 Username: ${username ? `@${username}` : `нет`}\n` +
                `🕐 Время: ${helpers.formatDate(new Date())}\n` +
                `──────────────────\n\n` +
                `📄 <b>Сообщение:</b>\n${helpers.escapeHtml(helpers.truncate(messageText || 'Медиафайл'))}\n\n` +
                `➖➖➖➖➖➖➖➖➖\n⚡️ <b>Действия:</b>`;
            
            let sentMessage;
            if (photoId) {
                sentMessage = await bot.sendPhoto(config.SUPPORT_GROUP_ID, photoId, { 
                    caption: groupMessage, 
                    parse_mode: 'HTML', 
                    reply_markup: helpers.getTicketKeyboard(userId, ticketNumber) 
                });
            } else {
                sentMessage = await bot.sendMessage(config.SUPPORT_GROUP_ID, groupMessage, { 
                    parse_mode: 'HTML', 
                    reply_markup: helpers.getTicketKeyboard(userId, ticketNumber) 
                });
            }
            
            ticketMessagesInGroup.set(ticketNumber, sentMessage.message_id);
            logger.info(`Новый тикет #${ticketNumber} от пользователя ${userId}`);
            
        } else {
            await db.addMessage(activeTicket.id, userId, messageText, photoId, true);
            await bot.sendMessage(chatId, config.MESSAGES.MSG_SENT, { parse_mode: 'HTML' });
            
            if (activeTicket.agent_id) {
                const agentMsg = config.MESSAGES.USER_MSG_PREFIX
                    .replace('%d', activeTicket.ticket_number)
                    .replace('%s', helpers.escapeHtml(msg.from.first_name || 'Пользователь'))
                    .replace('%d', userId)
                    .replace('%s', helpers.escapeHtml(helpers.truncate(messageText || 'Медиафайл')));
                
                if (photoId) {
                    await bot.sendPhoto(config.SUPPORT_GROUP_ID, photoId, { caption: agentMsg, parse_mode: 'HTML' });
                } else {
                    await bot.sendMessage(config.SUPPORT_GROUP_ID, agentMsg, { parse_mode: 'HTML' });
                }
            }
            logger.info(`Сообщение от пользователя ${userId} в тикет #${activeTicket.ticket_number}`);
        }
    } catch (error) {
        logger.error('Ошибка в handleUserMessage:', error.message);
        await bot.sendMessage(chatId, '❌ Произошла ошибка. Пожалуйста, попробуйте позже.');
    }
}

async function handleUserStatus(msg) {
    const userId = msg.from.id;
    const tickets = await db.getUserTickets(userId);
    
    if (tickets.length === 0) {
        await bot.sendMessage(msg.chat.id, '📭 У вас пока нет обращений.\nНапишите любое сообщение, чтобы создать обращение.');
        return;
    }
    
    let statusText = '📋 <b>Ваши обращения:</b>\n\n';
    for (const ticket of tickets) {
        const statusEmoji = {
            'open': '🟡',
            'in_progress': '🟢',
            'closed': '🔴'
        }[ticket.status] || '⚪';
        
        statusText += `${statusEmoji} <b>№${ticket.ticket_number}</b>\n`;
        statusText += `   Статус: ${ticket.status === 'open' ? 'Ожидает' : ticket.status === 'in_progress' ? 'В обработке' : 'Закрыто'}\n`;
        if (ticket.rating) statusText += `   Оценка: ${'⭐️'.repeat(ticket.rating)}\n`;
        statusText += `   Создано: ${helpers.formatDate(ticket.created_at)}\n`;
        if (ticket.closed_at) statusText += `   Закрыто: ${helpers.formatDate(ticket.closed_at)}\n`;
        statusText += `──────────────────\n`;
    }
    
    await bot.sendMessage(msg.chat.id, statusText, { parse_mode: 'HTML' });
}

async function handleUserClose(msg) {
    const userId = msg.from.id;
    const activeTicket = await db.getActiveTicket(userId);
    
    if (!activeTicket) {
        await bot.sendMessage(msg.chat.id, config.MESSAGES.NO_ACTIVE_TICKET, { parse_mode: 'HTML' });
        return;
    }
    
    await db.closeTicket(activeTicket.ticket_number, null, 'closed_by_user');
    await bot.sendMessage(msg.chat.id, 
        `✅ Обращение №${activeTicket.ticket_number} закрыто.\n\nСпасибо, что обратились в поддержку!`, 
        { parse_mode: 'HTML' }
    );
    
    await bot.sendMessage(config.SUPPORT_GROUP_ID, 
        `🔒 Пользователь самостоятельно закрыл обращение №${activeTicket.ticket_number}`);
}

// ========== ОБРАБОТЧИК АГЕНТОВ (С ПРОВЕРКОЙ ОТПРАВКИ) ==========
async function handleAgentMessage(msg) {
    if (msg.chat.id !== config.SUPPORT_GROUP_ID) return;
    
    const agentId = msg.from.id;
    const agentName = msg.from.first_name;
    const messageText = msg.text || msg.caption || '';
    const photoId = msg.photo ? msg.photo[msg.photo.length - 1].file_id : null;
    const replyToMsg = msg.reply_to_message;
    
    if (!messageText && !photoId) return;
    if (messageText.startsWith('/')) return;
    
    try {
        let ticketNumber = null;
        let userId = null;
        let ticketId = null;
        
        // Поиск по ответу на сообщение
        if (replyToMsg) {
            let fullText = replyToMsg.text || replyToMsg.caption || '';
            
            const ticketMatch = fullText.match(/№(\d+)/);
            if (ticketMatch) ticketNumber = parseInt(ticketMatch[1]);
            
            const userMatch = fullText.match(/ID: <code>(\d+)<\/code>/) || fullText.match(/ID: (\d+)/);
            if (userMatch) userId = parseInt(userMatch[1]);
            
            if (ticketNumber) {
                const ticket = await db.getTicketByNumber(ticketNumber);
                if (ticket) {
                    userId = ticket.user_id;
                    ticketId = ticket.id;
                }
            }
        }
        
        // Поиск по активному тикету агента
        if (!ticketNumber || !userId) {
            const activeTicket = await db.getAgentActiveTicket(agentId);
            if (activeTicket) {
                ticketNumber = activeTicket.ticket_number;
                userId = activeTicket.user_id;
                ticketId = activeTicket.id;
            }
        }
        
        if (!ticketNumber) {
            await bot.sendMessage(config.SUPPORT_GROUP_ID, 
                `❌ ${helpers.escapeHtml(agentName)}, не удалось определить тикет.\n\n` +
                `📌 <b>Как ответить пользователю:</b>\n` +
                `1️⃣ Нажмите "Ответить" на сообщение с карточкой тикета\n` +
                `2️⃣ Или сначала возьмите тикет кнопкой "✅ Взять репорт"`, 
                { reply_to_message_id: msg.message_id, parse_mode: 'HTML' });
            return;
        }
        
        if (!userId) {
            await bot.sendMessage(config.SUPPORT_GROUP_ID, 
                `❌ Не удалось определить пользователя для тикета №${ticketNumber}`, 
                { reply_to_message_id: msg.message_id });
            return;
        }
        
        // Сохраняем сообщение
        if (ticketId) {
            await db.addMessage(ticketId, agentId, messageText, photoId, false);
        }
        
        const userMessage = config.MESSAGES.AGENT_MSG_PREFIX
            .replace('%s', helpers.escapeHtml(agentName))
            .replace('%s', helpers.escapeHtml(messageText));
        
        let sendSuccess = false;
        let errorDetail = '';
        
        // Пытаемся отправить пользователю
        try {
            if (photoId) {
                await bot.sendPhoto(userId, photoId, { caption: userMessage, parse_mode: 'HTML' });
            } else {
                await bot.sendMessage(userId, userMessage, { parse_mode: 'HTML' });
            }
            sendSuccess = true;
            logger.info(`Агент ${agentName} ответил в тикет #${ticketNumber}`);
        } catch (sendError) {
            if (sendError.response && sendError.response.body) {
                const errorCode = sendError.response.body.error_code;
                if (errorCode === 403) {
                    errorDetail = '🚫 Пользователь заблокировал бота';
                } else if (errorCode === 400 && sendError.response.body.description?.includes('chat not found')) {
                    errorDetail = '🚫 Пользователь не начал диалог. Попросите написать /start';
                } else {
                    errorDetail = `❌ ${sendError.response.body.description || sendError.message}`;
                }
            } else {
                errorDetail = `❌ ${sendError.message}`;
            }
            logger.error(`Ошибка отправки: ${errorDetail}`);
        }
        
        // Ответ агенту
        if (sendSuccess) {
            await bot.sendMessage(config.SUPPORT_GROUP_ID, 
                `✅ <b>Сообщение ДОСТАВЛЕНО</b> пользователю (Тикет №${ticketNumber})`, 
                { reply_to_message_id: msg.message_id, parse_mode: 'HTML' });
        } else {
            const failMessage = 
                `${errorDetail}\n\n` +
                `⚠️ <b>Сообщение НЕ ДОСТАВЛЕНО</b> пользователю\n\n` +
                `💡 <b>Решение:</b> Пользователь должен написать боту любое сообщение или /start.\n` +
                `🔗 Ссылка на бота: https://t.me/SANJAR_DESIGN_BOT`;
            
            await bot.sendMessage(config.SUPPORT_GROUP_ID, failMessage, 
                { reply_to_message_id: msg.message_id, parse_mode: 'HTML' });
        }
        
    } catch (error) {
        logger.error('Ошибка в handleAgentMessage:', error.message);
        await bot.sendMessage(config.SUPPORT_GROUP_ID, 
            '❌ Произошла ошибка при обработке сообщения', 
            { reply_to_message_id: msg.message_id });
    }
}

// ========== ОБРАБОТЧИК КНОПОК ==========
async function handleCallback(query) {
    const chatId = query.message.chat.id;
    const messageId = query.message.message_id;
    const agentId = query.from.id;
    const agentName = query.from.first_name;
    const callbackData = query.data;
    
    await bot.answerCallbackQuery(query.id);
    
    try {
        // Взять репорт
        if (callbackData.startsWith('take_')) {
            const parts = callbackData.split('_');
            const userId = parseInt(parts[1]);
            const ticketNumber = parseInt(parts[2]);
            
            const activeTicket = await db.getActiveTicket(userId);
            
            if (!activeTicket || activeTicket.ticket_number !== ticketNumber) {
                await bot.editMessageText(`❌ Обращение №${ticketNumber} уже закрыто`, 
                    { chat_id: chatId, message_id: messageId, parse_mode: 'HTML' });
                return;
            }
            
            if (activeTicket.agent_id && activeTicket.agent_id !== agentId) {
                await bot.answerCallbackQuery(query.id, 
                    { text: `❌ Это обращение уже взял ${activeTicket.agent_name}`, show_alert: true });
                return;
            }
            
            await db.assignAgent(ticketNumber, agentId, agentName);
            await db.updateAgentName(agentId, agentName);
            
            const updatedText = query.message.text + `\n\n✅ <b>Репорт взял:</b> ${helpers.escapeHtml(agentName)}`;
            await bot.editMessageText(updatedText, { 
                chat_id: chatId, 
                message_id: messageId, 
                parse_mode: 'HTML'
            });
            
            // Уведомляем пользователя
            try {
                await bot.sendMessage(userId, 
                    config.MESSAGES.TICKET_IN_PROGRESS.replace('%d', ticketNumber).replace('%s', helpers.escapeHtml(agentName)), 
                    { parse_mode: 'HTML' });
            } catch (error) {
                logger.warn(`Не удалось уведомить пользователя: ${error.message}`);
            }
            
            await bot.sendMessage(config.SUPPORT_GROUP_ID, 
                `👨‍💻 Агент ${helpers.escapeHtml(agentName)} взял в работу обращение №${ticketNumber}`);
            logger.info(`Агент ${agentName} взял тикет #${ticketNumber}`);
        }
        
        // Закрыть вопрос
        else if (callbackData.startsWith('close_')) {
            const parts = callbackData.split('_');
            const userId = parseInt(parts[1]);
            const ticketNumber = parseInt(parts[2]);
            
            const activeTicket = await db.getActiveTicket(userId);
            
            if (!activeTicket || activeTicket.ticket_number !== ticketNumber) {
                await bot.editMessageText(`❌ Обращение №${ticketNumber} уже закрыто`, 
                    { chat_id: chatId, message_id: messageId, parse_mode: 'HTML' });
                return;
            }
            
            await db.closeTicket(ticketNumber, null, 'closed_by_agent');
            
            // Отправляем запрос оценки
            try {
                await bot.sendMessage(userId, 
                    config.MESSAGES.TICKET_CLOSED.replace('%d', ticketNumber).replace('%s', helpers.escapeHtml(agentName)), 
                    { parse_mode: 'HTML', reply_markup: helpers.getRatingKeyboard(ticketNumber, agentId) });
            } catch (error) {
                logger.warn(`Не удалось отправить запрос оценки: ${error.message}`);
            }
            
            await bot.editMessageText(query.message.text + `\n\n🔒 <b>Обращение закрыто агентом ${helpers.escapeHtml(agentName)}</b>`, 
                { chat_id: chatId, message_id: messageId, parse_mode: 'HTML' });
            
            await bot.sendMessage(config.SUPPORT_GROUP_ID, 
                `🔒 Агент ${helpers.escapeHtml(agentName)} закрыл обращение №${ticketNumber}`);
            logger.info(`Агент ${agentName} закрыл тикет #${ticketNumber}`);
        }
        
        // Оценка
        else if (callbackData.startsWith('rate_')) {
            const parts = callbackData.split('_');
            const agentIdRated = parseInt(parts[1]);
            const ticketNumber = parseInt(parts[2]);
            const rating = parseInt(parts[3]);
            
            await db.closeTicket(ticketNumber, rating, 'rated');
            
            // Обновляем рейтинг агента
            db.db.run(
                `UPDATE agents SET avg_rating = (avg_rating * total_tickets + ?) / (total_tickets + 1) WHERE user_id = ?`,
                [rating, agentIdRated]
            );
            
            await bot.sendMessage(chatId, config.MESSAGES.RATING_THANKS.replace('%d', rating), 
                { parse_mode: 'HTML' });
            await bot.deleteMessage(chatId, messageId).catch(() => {});
            
            await bot.sendMessage(config.SUPPORT_GROUP_ID, 
                `⭐️ Пользователь оценил работу агента на ${rating}/5 за тикет №${ticketNumber}`);
        }
        
    } catch (error) {
        logger.error('Ошибка в handleCallback:', error.message);
        await bot.answerCallbackQuery(query.id, { text: '❌ Произошла ошибка', show_alert: true });
    }
}

// ========== КОМАНДЫ ==========
bot.onText(/\/start/, async (msg) => {
    if (msg.chat.type !== 'private') return;
    
    await bot.sendMessage(msg.chat.id, config.MESSAGES.WELCOME, { 
        parse_mode: 'HTML',
        reply_markup: helpers.getMainMenuKeyboard()
    });
    
    logger.info(`Пользователь ${msg.from.first_name} (${msg.from.id}) начал диалог`);
});

bot.onText(/\/help/, async (msg) => {
    await bot.sendMessage(msg.chat.id, config.MESSAGES.HELP, { parse_mode: 'HTML' });
});

bot.onText(/\/status/, async (msg) => {
    await handleUserStatus(msg);
});

bot.onText(/\/close/, async (msg) => {
    await handleUserClose(msg);
});

bot.onText(/\/stats/, async (msg) => {
    if (!config.ADMIN_IDS.includes(msg.from.id)) return;
    
    const stats = await db.getStats();
    const status = 
        `📊 <b>СТАТИСТИКА ПОДДЕРЖКИ</b>\n\n` +
        `🟡 Открытых: ${stats.open_tickets || 0}\n` +
        `🟢 В обработке: ${stats.in_progress_tickets || 0}\n` +
        `🔴 Закрытых: ${stats.closed_tickets || 0}\n` +
        `──────────────────\n` +
        `⭐️ Средняя оценка: ${stats.avg_rating ? stats.avg_rating.toFixed(2) : 'Нет оценок'}\n` +
        `👥 Всего пользователей: ${stats.total_users || 0}\n` +
        `👨‍💻 Активных агентов: ${stats.active_agents || 0}`;
    
    await bot.sendMessage(msg.chat.id, status, { parse_mode: 'HTML' });
});

bot.onText(/\/check/, async (msg) => {
    if (!config.ADMIN_IDS.includes(msg.from.id)) return;
    
    const checkUserId = msg.reply_to_message?.from?.id || msg.from.id;
    const results = [];
    
    try {
        const me = await bot.getMe();
        results.push(`✅ Бот: @${me.username}`);
        
        const stats = await db.getStats();
        results.push(`📊 Тикетов: ${stats.open_tickets} открыто, ${stats.in_progress_tickets} в работе`);
        
        try {
            await bot.sendChatAction(checkUserId, 'typing');
            results.push(`✅ Бот МОЖЕТ отправлять сообщения пользователю ${checkUserId}`);
        } catch (error) {
            const errorMsg = error.response?.body?.description || error.message;
            if (errorMsg.includes('bot was blocked')) {
                results.push(`❌ Пользователь заблокировал бота`);
            } else if (errorMsg.includes('chat not found')) {
                results.push(`❌ Пользователь НЕ НАЧАЛ ДИАЛОГ. Нужен /start`);
            } else {
                results.push(`❌ ${errorMsg}`);
            }
        }
        
        await bot.sendMessage(msg.chat.id, results.join('\n'), { parse_mode: 'HTML' });
    } catch (error) {
        await bot.sendMessage(msg.chat.id, `❌ Ошибка: ${error.message}`);
    }
});

// ========== ГЛАВНЫЕ ОБРАБОТЧИКИ ==========
bot.on('message', async (msg) => {
    try {
        if (msg.chat.type === 'private') {
            await handleUserMessage(msg);
        } else if (msg.chat.id === config.SUPPORT_GROUP_ID) {
            await handleAgentMessage(msg);
        }
    } catch (error) {
        logger.error('Ошибка в обработчике сообщений:', error.message);
    }
});

bot.on('callback_query', async (query) => {
    try {
        await handleCallback(query);
    } catch (error) {
        logger.error('Ошибка в обработчике callback:', error.message);
    }
});

// ========== ЗАПУСК ==========
logger.info('🚀 БОТ ПОДДЕРЖКИ V2.0 ЗАПУЩЕН 🚀');
logger.info(`✅ Группа поддержки: ${config.SUPPORT_GROUP_ID}`);
logger.info(`👥 Администраторы: ${config.ADMIN_IDS.join(', ')}`);

bot.getMe().then(me => {
    logger.info(`🔗 Ссылка на бота: https://t.me/${me.username}`);
});

process.on('uncaughtException', (error) => {
    logger.error('Uncaught Exception:', error.message);
});

process.on('unhandledRejection', (error) => {
    logger.error('Unhandled Rejection:', error.message);
});