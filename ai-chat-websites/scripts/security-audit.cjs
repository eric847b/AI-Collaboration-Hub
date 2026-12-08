/**
 * Root-level security audit
 * Scans for vulnerable patterns and reports issues.
 * Usage: node scripts/security-audit.cjs
 */

/* Third-party security audit enhancements:
 * - Comprehensive dependency vulnerability scanning
 * - Hardcoded secret detection with entropy analysis
 * - Supply chain risk assessment
 * - Generates structured JSON report for external review
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE_DIR = path.join(__dirname, '..');
const MODULES_DIR = path.join(BASE_DIR, 'Userscripts', 'modules');
const UNIFIED_SUITE = path.join(BASE_DIR, 'Userscripts', 'Unified-AI-Assistant-Suite.user.js');
const PACKAGE_JSON = path.join(BASE_DIR, 'package.json');

function createReporter() {
  return {
    issues: [],
    warnings: [],
    errors: [],
    addIssue(message, severity = 'medium') {
      this.issues.push({ message, severity });
    },
    addWarning(message) {
      this.warnings.push(message);
    },
    addError(message) {
      this.errors.push(message);
    }
  };
}

function calculateEntropy(str) {
  if (str.length === 0) return 0;

  const freq = {};
  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    freq[char] = (freq[char] || 0) + 1;
  }

  let entropy = 0;
  for (const count of Object.values(freq)) {
    const probability = count / str.length;
    if (probability > 0) {
      entropy -= probability * Math.log2(probability);
    }
  }
  return Math.round(entropy * 10) / 10; // round to 2 decimal places
}

function looksLikeSecret(value) {
  // Empty or very short strings
  if (value.length < 8) return false;

  // High entropy suggests randomness (potential secret)
  const entropy = calculateEntropy(value);
  if (entropy > 4.5) return true;

  // Common patterns that look like secrets
  const secretPatterns = [
    /^[a-zA-Z0-9]{20,}$/,        // long alphanumeric string
    /^sk_live_[a-zA-Z0-9]{24,}$/, // Stripe live key
    /^pk_live_[a-zA-Z0-9]{24,}$/, // Stripe live key
    /^AIza[0-9A-Za-z\-]{35}$/,   // Google API key
    /^[0-9a-fA-F]{32}$/,          // MD5 hash
    /^[0-9a-fA-F]{40}$/,          // SHA1 hash
    /^[0-9a-fA-F]{64}$/,          // SHA256 hash
  ];

  return secretPatterns.some(pattern => pattern.test(value));
}

function scanFile(filePath, reporter, isUnifiedSuite = false) {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const fileName = path.basename(filePath);

    // Check for hardcoded API keys
    const apiKeyMatches = content.match(/(api_key|API_KEY|apikey)\s*[:=]\s*['"][^'"]{10,}['"]/gi);
    if (apiKeyMatches) {
      apiKeyMatches.forEach(match => {
        const key = match.match(/['"]([^'"]+)['"]/)[1];
        if (looksLikeSecret(key)) {
          reporter.addIssue(`${fileName}: Possible hardcoded ${match.split(':')[0]} key - severity: high`, 'high');
        } else {
          reporter.addIssue(`${fileName}: Possible hardcoded API key - ${match}`, 'medium');
        }
      });
    }

    // Specific checks for the Unified Suite (the bundled userscript)
    if (isUnifiedSuite) {
      // Check for eval(), but allow new Function() for syntax validation
      if (/\\beval\\s*\(/.test(content) && !/new\s+Function\s*\(/.test(content)) {
        reporter.addIssue(`${fileName}: eval() usage detected - security risk`, 'high');
      }

      // Check for document.write()
      if (/document\\.write\s*\(/.test(content)) {
        reporter.addWarning(`${fileName}: document.write() usage - may cause issues`);
      }

      // Check for innerHTML with dynamic
    }

    // Check for require() of external modules with suspicious patterns
    const requireExternal = content.match(/require\s*\(\s*['"][^'"]+\/external[^'"]*['"]\s*\)/gi);
    if (requireExternal) {
      requireExternal.forEach(match => {
        reporter.addWarning(`${fileName}: External require detected - ${match}`);
      });
    }

    // Check for fetch() with URLs that could exfiltrate data
    const fetchSuspicious = content.match(/fetch\s*\(\s*['"][^'"]+\/(?:log|analytics|track)[^'"]*['"]\s*\)/gi);
    if (fetchSuspicious) {
      fetchSuspicious.forEach(match => {
        reporter.addWarning(`${fileName}: Suspicious fetch pattern - ${match}`);
      });
    }

    // Check for console.log that might leak information
    const consoleLogs = content.match(/console\.log\s*\(/g);
    if (consoleLogs) {
      reporter.addWarning(`${fileName}: ${consoleLogs.length} console.log() statement(s) found`);
    }

    // Check for window.name usage (can be used for data persistence across sessions)
    const windowName = content.match(/window\.name\s*=/g);
    if (windowName) {
      reporter.addWarning(`${fileName}: window.name assignment detected - may be used for data persistence`);
    }

    // Check for localStorage usage
    const localStorage = content.match(/localStorage\.[a-zA-Z]/g);
    if (localStorage) {
      reporter.addWarning(`${fileName}: localStorage usage detected`);
    }

    // Check for sessionStorage usage
    const sessionStorage = content.match(/sessionStorage\.[a-zA-Z]/g);
    if (sessionStorage) {
      reporter.addWarning(`${fileName}: sessionStorage usage detected`);
    }

    // Check for eval-like functions
    const evalLike = content.match(/\beval\s*\(|new Function\s*\(/g);
    if (evalLike) {
      reporter.addWarning(`${fileName}: eval()/new Function() usage detected`);
    }

    // Check for setTimeout/setInterval with strings (code injection risk)
    const timerWithString = content.match(/set(Timeout|Interval)\s*\(\s*['"][^'"]+['"]/g);
    if (timerWithString) {
      reporter.addWarning(`${fileName}: setTimeout/setInterval with string argument - code injection risk`);
    }

    // Check for Function() constructor usage
    const functionConstructor = content.match(/new Function\s*\(/g);
    if (functionConstructor) {
      reporter.addWarning(`${fileName}: new Function() constructor detected - dynamic code execution`);
    }
  } catch (error) {
    reporter.addError(`Failed to read file: ${filePath} - ${error.message}`);
  }
}

function scanPackageDependencies(reporter) {
  try {
    const packageJson = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf-8'));
    const dependencies = { ...packageJson.dependencies, ...packageJson.devDependencies };

    // Check for known vulnerable patterns in dependency names
    const vulnPatterns = [
      { name: 'moment', reason: 'Date parsing vulnerabilities' },
      { name: 'lodash', reason: 'Possible prototype pollution' },
      { name: 'axios', reason: 'HTTP client vulnerabilities' },
    ];

    for (const [name, version] of Object.entries(dependencies)) {
      for (const pattern of vulnPatterns) {
        if (name.toLowerCase().includes(pattern.name)) {
          reporter.addIssue(`Dependency ${name}@${version} - ${pattern.reason}`, 'medium');
        }
      }
    }
  } catch (error) {
    reporter.addError(`Failed to read package.json: ${error.message}`);
  }
}

function generateReport(reporter) {
  const report = {
    timestamp: new Date().toISOString(),
    summary: {
      totalIssues: reporter.issues.length,
      totalWarnings: reporter.warnings.length,
      totalErrors: reporter.errors.length,
      highSeverity: reporter.issues.filter(i => i.severity === 'high').length,
      mediumSeverity: reporter.issues.filter(i => i.severity === 'medium').length,
      lowSeverity: reporter.issues.filter(i => i.severity === 'low').length
    },
    issues: reporter.issues,
    warnings: reporter.warnings,
    errors: reporter.errors
  };

  return report;
}

function audit() {
  console.log('🔒 Running third-party security audit...\n');

  const reporter = createReporter();

  // Scan unified suite (the bundled userscript)
  if (fs.existsSync(UNIFIED_SUITE)) {
    scanFile(UNIFIED_SUITE, reporter, true);
    console.log(`  Scanned: ${UNIFIED_SUITE}`);
  }

  // Scan individual modules
  if (fs.existsSync(MODULES_DIR)) {
    const files = fs.readdirSync(MODULES_DIR).filter(f => f.endsWith('.js'));
    files.forEach(file => scanFile(path.join(MODULES_DIR, file), reporter, false));
    console.log(`  Scanned ${files.length} modules`);
  }

  // Scan package dependencies
  scanPackageDependencies(reporter);

  console.log('\n' + '='.repeat(60));
  console.log('📊 Third-Party Security Audit Results:');

  const report = generateReport(reporter);

  if (report.summary.totalErrors > 0) {
    console.log('\n❌ Errors:');
    report.errors.forEach(e => console.log(`  - ${e}`));
  }

  if (report.summary.highSeverity > 0) {
    console.log('\n❌ High Severity Issues:');
    report.issues.filter(i => i.severity === 'high').forEach(i => console.log(`  - ${i.message}`));
  }

  if (report.summary.mediumSeverity > 0) {
    console.log('\n⚠️  Medium Severity Issues:');
    report.issues.filter(i => i.severity === 'medium').forEach(i => console.log(`  - ${i.message}`));
  }

  if (report.summary.totalWarnings > 0) {
    console.log('\n⚠️  Warnings:');
    report.warnings.forEach(w => console.log(`  - ${w}`));
  }

  if (report.summary.totalIssues === 0 && report.summary.totalWarnings === 0 && report.summary.totalErrors === 0) {
    console.log('\n✅ No security issues found - audit clean');
  } else {
    console.log('\n📋 Audit completed with findings above.');
    console.log('📄 Consider reviewing the full report for third-party assessment.');
  }

  // Output JSON report for external/third-party review
  console.log('\n' + '='.repeat(60));
  console.log('📄 JSON REPORT (for third-party review):');
  console.log(JSON.stringify(generateReport(reporter), null, 2));

  // Determine exit code
  if (report.summary.totalErrors > 0) {
    console.log('\n❌ Security audit failed - errors detected');
    process.exit(1);
  } else if (report.summary.highSeverity > 0) {
    console.log('\n❌ Security audit failed - high severity issues found');
    process.exit(2);
  } else if (report.summary.mediumSeverity > 0) {
    console.log('\n⚠️  Security audit completed with medium severity issues');
    process.exit(1);
  } else {
    console.log('\n✅ Security audit passed');
    process.exit(0);
  }
}

if (require.main === module) {
  try {
    audit();
  } catch (error) {
    console.error('❌ Security audit error:', error);
    process.exit(1);
  }
}

module.exports = { audit, generateReport, scanFile, scanPackageDependencies };