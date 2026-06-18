// windows-pause.js
const { exec } = require('child_process');

// Путь будет передан извне
let PSSUSPEND_PATH = null;

function setPath(path) {
    PSSUSPEND_PATH = path;
}

function suspend(pid) {
    return new Promise((resolve, reject) => {
        if (!PSSUSPEND_PATH) {
            return reject(new Error('PsSuspend путь не установлен'));
        }
        exec(`"${PSSUSPEND_PATH}" ${pid} -accepteula`, (error) => {
            if (error) return reject(error);
            resolve();
        });
    });
}

function resume(pid) {
    return new Promise((resolve, reject) => {
        if (!PSSUSPEND_PATH) {
            return reject(new Error('PsSuspend путь не установлен'));
        }
        exec(`"${PSSUSPEND_PATH}" -r ${pid} -accepteula`, (error) => {
            if (error) return reject(error);
            resolve();
        });
    });
}

module.exports = { setPath, suspend, resume };