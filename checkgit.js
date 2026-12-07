const { execSync } = require('child_process');
try {
  const status = execSync('git status', { cwd: 'C:\\Users\\ejdea\\OneDrive\\Documents\\GitHub' });
  console.log(status.toString());
} catch (e) {
  console.error(e.message);
}