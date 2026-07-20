const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const os = require('os');
const QRCode = require('qrcode');

const app = express();
const server = http.createServer(app);

const io = new Server(server, { maxHttpBufferSize: 1e9 });

app.use(express.static('public'));
app.use(express.json({ limit: '1gb' }));

const usersFile = path.join(__dirname, 'data', 'users.json');
const chatsFile = path.join(__dirname, 'data', 'chats.json');

const defaultUserAvatar = "data:image/svg+xml;charset=UTF-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%2394a3b8'%3E%3Cpath d='M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'/%3E%3C/svg%3E";
const defaultGroupAvatar = "data:image/svg+xml;charset=UTF-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%2394a3b8'%3E%3Cpath d='M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z'/%3E%3C/svg%3E";

function readData(file) {
    if (!fs.existsSync(file)) return file === usersFile ? {} : { messages: [], groups: [] };
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeData(file, data) {
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

const qrSessions = {};
const activeSessions = new Map(); // Хранилище активных подключений: socket.id -> данные сессии

app.get('/api/poll', (req, res) => {
    const username = req.query.username;
    if (!username) return res.status(400).json({ error: 'No username' });

    const users = readData(usersFile);
    const chats = readData(chatsFile);

    if (!users[username]) return res.status(404).json({ error: 'User not found' });
    if (users[username].isBanned) return res.status(403).json({ banned: true, reason: users[username].banReason || 'Причина не указана' });

    const myChats = new Set();
    (chats.messages || []).forEach(m => {
        if (m.from === username) myChats.add(m.to);
        if (m.to === username) myChats.add(m.from);
    });

    const myGroups = (chats.groups || []).filter(g => g.members && g.members.includes(username));

    let adminData = null;
    if (username === 'ZberMak') {
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        adminData = {
            totalUsers: Object.keys(users).length,
            totalMessages: (chats.messages || []).length,
            totalGroups: (chats.groups || []).length,
            memoryUsage: ((totalMem - freeMem) / totalMem * 100).toFixed(1) + '%',
            uptime: (os.uptime() / 3600).toFixed(1) + ' ч.'
        };
    }

    res.json({
        banned: false,
        chats: Array.from(myChats),
        groups: myGroups,
        allUsers: Object.keys(users).map(u => ({
            username: u,
            avatar: users[u].avatar || defaultUserAvatar,
            isVerified: users[u].isVerified || false,
            isBanned: users[u].isBanned || false
        })),
        adminData
    });
});

io.on('connection', (socket) => {
    const userAgent = socket.request.headers['user-agent'] || 'Неизвестное устройство';
    let ip = socket.handshake.address;
    if (ip === '::1') ip = 'localhost';

    socket.on('disconnect', () => {
        activeSessions.delete(socket.id);
    });

    socket.on('request_qr', async () => {
        const sessionId = 'qr_' + Math.random().toString(36).substring(2, 15);
        qrSessions[sessionId] = { socketId: socket.id, status: 'pending' };
        try {
            const url = `neochat://login?session=${sessionId}`;
            const qrImage = await QRCode.toDataURL(url, { color: { dark: '#000000', light: '#ffffff' }, margin: 2, width: 190 });
            socket.emit('qr_generated', { qrImage, sessionId, url });
        } catch (err) { console.error(err); }
    });

    socket.on('confirm_qr_login', ({ sessionId, username }) => {
        const session = qrSessions[sessionId];
        if (session && session.status === 'pending') {
            const users = readData(usersFile);
            if (users[username]) {
                io.to(session.socketId).emit('login_success', users[username]);
                delete qrSessions[sessionId];
            }
        }
    });

    function registerSession(username) {
        activeSessions.set(socket.id, { socketId: socket.id, username, ip, userAgent, time: Date.now() });
    }

    socket.on('auth_with_cookie', (username) => {
        const users = readData(usersFile);
        if (users[username] && !users[username].isBanned) {
            registerSession(username);
            socket.emit('login_success', users[username]);
        } else {
            socket.emit('cookie_auth_failed');
        }
    });

    socket.on('register', ({ username, password }) => {
        const users = readData(usersFile);
        if (users[username]) return socket.emit('auth_error', 'Пользователь с таким ником уже существует');
        users[username] = { username, password, theme: 'dark', blocked: [], isVerified: username === 'ZberMak', isBanned: false, avatar: defaultUserAvatar };
        writeData(usersFile, users);
        registerSession(username);
        socket.emit('login_success', users[username]);
    });

    socket.on('login', ({ username, password }) => {
        const users = readData(usersFile);
        const user = users[username];
        if (!user || user.password !== password) return socket.emit('auth_error', 'Неверный логин или пароль');
        if (user.isBanned) return socket.emit('auth_error', 'Ваш аккаунт заблокирован. Причина: ' + (user.banReason || 'Не указана'));
        registerSession(username);
        socket.emit('login_success', user);
    });

    // --- УПРАВЛЕНИЕ СЕССИЯМИ ---
    socket.on('get_sessions', (username) => {
        const sessions = [];
        for (const [id, data] of activeSessions.entries()) {
            if (data.username === username) sessions.push(data);
        }
        socket.emit('sessions_list', sessions);
    });

    socket.on('terminate_session', (targetSocketId) => {
        const targetSession = activeSessions.get(targetSocketId);
        if (targetSession) {
            io.to(targetSocketId).emit('force_logout', 'Сессия завершена с другого устройства.');
            io.sockets.sockets.get(targetSocketId)?.disconnect();
            activeSessions.delete(targetSocketId);
        }
        // Отправляем обновленный список
        const sessions = [];
        for (const [id, data] of activeSessions.entries()) {
            if (data.username === activeSessions.get(socket.id)?.username) sessions.push(data);
        }
        socket.emit('sessions_list', sessions);
    });

    socket.on('update_profile', ({ username, newAvatar }) => {
        const users = readData(usersFile);
        if (users[username]) {
            if (newAvatar) users[username].avatar = newAvatar;
            writeData(usersFile, users);
            socket.emit('profile_updated', users[username]);
        }
    });

    socket.on('change_password', ({ username, oldPassword, newPassword }) => {
        const users = readData(usersFile);
        const user = users[username];
        if (!user || user.password !== oldPassword) return socket.emit('error_message', 'Неверный старый пароль');
        user.password = newPassword;
        writeData(usersFile, users);
        socket.emit('password_changed_success', 'Пароль успешно изменен!');
    });

    socket.on('load_history', ({ user1, user2 }) => {
        const chats = readData(chatsFile);
        const history = (chats.messages || []).filter(m => 
            (m.from === user1 && m.to === user2) || 
            (m.from === user2 && m.to === user1) ||
            (m.to === user2 && chats.groups && chats.groups.find(g => g.name === user2))
        );
        socket.emit('history_loaded', history);
    });

    socket.on('admin_toggle_verify', ({ adminUser, targetUser, status }) => {
        if (adminUser !== 'ZberMak') return;
        const users = readData(usersFile);
        if (users[targetUser]) {
            users[targetUser].isVerified = status;
            writeData(usersFile, users);
            io.emit('user_data_updated', users[targetUser]);
        }
    });

    socket.on('admin_toggle_ban', ({ adminUser, targetUser, status, reason }) => {
        if (adminUser !== 'ZberMak') return;
        const users = readData(usersFile);
        if (users[targetUser]) {
            users[targetUser].isBanned = status;
            if (status) users[targetUser].banReason = reason; else delete users[targetUser].banReason;
            writeData(usersFile, users);
            io.emit('user_banned_event', { username: targetUser, isBanned: status, reason: users[targetUser].banReason });
        }
    });

    socket.on('search_users', ({ query, currentUser }) => {
        const users = readData(usersFile);
        const results = Object.keys(users)
            .filter(u => u.toLowerCase().includes(query.toLowerCase()) && u !== currentUser && !users[u].isBanned)
            .map(u => ({ username: u, avatar: users[u].avatar || defaultUserAvatar, isVerified: users[u].isVerified }));
        socket.emit('search_results', results);
    });

    socket.on('get_all_users', (currentUser) => {
        const users = readData(usersFile);
        const list = Object.keys(users).filter(u => u !== currentUser && !users[u].isBanned)
            .map(u => ({ username: u, avatar: users[u].avatar || defaultUserAvatar, isVerified: users[u].isVerified }));
        socket.emit('all_users_list', list);
    });

    socket.on('toggle_block', ({ currentUser, targetUser }) => {
        const users = readData(usersFile);
        const user = users[currentUser];
        if (!user) return;
        const index = user.blocked.indexOf(targetUser);
        if (index === -1) user.blocked.push(targetUser); else user.blocked.splice(index, 1);
        writeData(usersFile, users);
        socket.emit('profile_updated', user);
    });

    socket.on('send_message', (msg) => {
        const users = readData(usersFile);
        const recipient = users[msg.to];
        if (recipient && recipient.blocked && recipient.blocked.includes(msg.from)) {
            return socket.emit('error_message', 'Вы заблокированы этим пользователем');
        }
        const chats = readData(chatsFile);
        chats.messages = chats.messages || [];
        chats.messages.push(msg);
        writeData(chatsFile, chats);
        io.emit('new_message', msg);
    });

    socket.on('create_group', ({ name, avatar, creator, members }) => {
        const chats = readData(chatsFile);
        chats.groups = chats.groups || [];
        const groupAvatar = avatar || defaultGroupAvatar;
        const newGroup = { id: 'group_' + Date.now(), name, avatar: groupAvatar, creator, members: [creator, ...members] };
        chats.groups.push(newGroup);
        writeData(chatsFile, chats);
        io.emit('group_created', newGroup);
    });
});

if (!fs.existsSync(path.join(__dirname, 'data'))) fs.mkdirSync(path.join(__dirname, 'data'));
server.listen(3000, () => console.log('NeoChat запущен на http://localhost:3000'));