const { exec } = require('child_process');
exec('git pull origin fix/mutation-probe-cleanup-race', { cwd: 'C:\\Users\\ejdea\\OneDrive\\Documents\\GitHub' }, (error, stdout, stderr) => {
  if (error) {
    console.error(`exec error: ${error.message}`);
    return;
  }
  console.log(stdout);
  if (stderr) console.error(stderr);
});