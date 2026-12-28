// Никаких соединений дальше этого компьютера: эталон не должен зависеть от сети
const net = require('net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = (o && typeof o === 'object' ? o.host || (o.path ? '' : 'localhost') : typeof args[1] === 'string' ? args[1] : 'localhost').replace(/[[\]]/g, '');
  if (!host || host === 'localhost' || host === '::1' || host.startsWith('127.')) return connect.apply(this, args);
  process.nextTick(() => this.destroy(Object.assign(new Error('offline: ' + host), { code: 'ENETUNREACH' })));
  return this;
};
