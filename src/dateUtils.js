/**
 * Date utilities for consistent date formatting across the application
 */

/**
 * Convert date to US format MM/DD/YYYY in Georgian timezone
 * @param {Date} date - Date object
 * @returns {string} Date in MM/DD/YYYY format
 */
function toUSDate(date) {
  return date.toLocaleDateString('en-US', {
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Tbilisi'
  });
}

/**
 * Format date in Georgian timezone
 * @param {Date} date - Date object
 * @returns {string} Date in YYYY-MM-DD format
 */
function formatDateSafe(date) {
  return date.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tbilisi' });
}

/**
 * Convert MM/DD/YYYY to YYYY-MM-DD format
 * @param {string} dateStr - Date string in MM/DD/YYYY format
 * @returns {string} Date in YYYY-MM-DD format
 */
function convertDateFormat(dateStr) {
  if (dateStr.includes('/')) {
    const [month, day, year] = dateStr.split('/');
    return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  }
  return dateStr;
}

/**
 * Get default date range: from today to end of month 2 months ahead
 * @returns {Object} Object with startDate and endDate
 */
function getDefaultDateRange() {
  const today = new Date();
  const georgianToday = new Date(today.toLocaleDateString('en-CA', { timeZone: 'Asia/Tbilisi' }));
  
  const startDate = new Date(georgianToday);
  const endDate = new Date(georgianToday);
  
  // End date: last day of month 2 months ahead
  endDate.setMonth(georgianToday.getMonth() + 3, 0); // +3 months then day 0 = last day of previous month
  
  return { startDate, endDate };
}

/**
 * Convert date string for internal processing
 * @param {string} dateStr - Date string in YYYY-MM-DD format
 * @returns {string} Date in MM/DD/YYYY format for API calls
 */
function convertDateForAPI(dateStr) {
  const [year, month, day] = dateStr.split('-');
  return `${month.padStart(2, '0')}/${day.padStart(2, '0')}/${year}`;
}

module.exports = {
  toUSDate,
  formatDateSafe,
  convertDateFormat,
  getDefaultDateRange,
  convertDateForAPI
}; 