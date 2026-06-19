const fetch = require('node-fetch');
const cheerio = require('cheerio');
const SessionManager = require('./sessionManager');
const sessionManager = SessionManager.getInstance();
const DataService = require('./dataService');
const { CITIES, CITY_NAMES, API_ENDPOINTS, DEFAULT_VALUES, APP_SETTINGS, CHECK_MODES, PROCESSING_STATES, HTTP_HEADERS } = require('./constants');
const { toUSDate, formatDateSafe, convertDateFormat, getDefaultDateRange } = require('./dateUtils');
const { extractCookies, createHeadersWithOrigin, createJSONHeaders } = require('./httpUtils');

class TicketChecker {
  constructor(options = {}) {
    this.BASE_URL = API_ENDPOINTS.BASE_URL;
    this.TICKETS_URL = `${this.BASE_URL}${API_ENDPOINTS.TICKETS}`;
    this.CHECK_DEST_URL = `${this.BASE_URL}${API_ENDPOINTS.CHECK_DEST}`;
    this.CHECK_FLIGHT_URL = `${this.BASE_URL}${API_ENDPOINTS.CHECK_FLIGHT}`;
    
    // Get default dates: from today to end of month 2 months ahead
    const defaultDates = getDefaultDateRange();
    
    this.options = {
      departure: options.departure || DEFAULT_VALUES.DEPARTURE,
      arrival: options.arrival || DEFAULT_VALUES.ARRIVAL,
      startDate: options.startDate || defaultDates.startDate,
      endDate: options.endDate || defaultDates.endDate,
      checkReturn: options.checkReturn !== undefined ? options.checkReturn : DEFAULT_VALUES.CHECK_RETURN,
      adultCount: options.adultCount || DEFAULT_VALUES.ADULT_COUNT,
      checkMode: options.checkMode || (options.checkQuantity ? CHECK_MODES.FIND_MAX : CHECK_MODES.AVAILABILITY),
      exactAmount: options.exactAmount || DEFAULT_VALUES.EXACT_AMOUNT,
      onProgress: options.onProgress || (() => {}),
      onResult: options.onResult || (() => {})
    };
    
    this.headers = createHeadersWithOrigin(HTTP_HEADERS, this.BASE_URL, this.TICKETS_URL);
    
    // Initialize caches
    this.quantityCache = new Map();
    this.scheduleCache = new Map();
    
    // Initialize counters
    this.resetCounters();
    
    // Current processing state
    this.currentState = PROCESSING_STATES.INITIAL;
    
    // Use injected DataService or create a local one (CLI usage)
    this.dataService = options.dataService || new DataService();
  }

  resetCounters() {
    this.totalChecks = 0;
    this.completedChecks = 0;
  }

  // Use session manager to get cookies
  async getSessionCookies() {
    return sessionManager.getSessionCookies();
  }

  async checkDestinations(departureId) {
    try {
      const departureName = CITY_NAMES[departureId] || departureId;
      console.log(`Fetching destinations from ${departureName}`);
      const response = await fetch(`${this.CHECK_DEST_URL}/${departureId}`, {
        method: 'GET',
        headers: createJSONHeaders(this.headers)
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const data = await response.json();
      return data;
    } catch (error) {
      console.error('Error checking destinations:', error);
      throw error;
    }
  }

  async checkFlightSchedule(departureId, arrivalId) {
    // Создаем ключ кеша
    const cacheKey = `${departureId}-${arrivalId}`;
    
    // Проверяем наличие данных в кеше
    if (this.scheduleCache.has(cacheKey)) {
      console.log(`Using cached schedule for ${CITY_NAMES[departureId]} -> ${CITY_NAMES[arrivalId]}`);
      return this.scheduleCache.get(cacheKey);
    }
    
    try {
      const departureName = CITY_NAMES[departureId] || departureId;
      const arrivalName = CITY_NAMES[arrivalId] || arrivalId;
      console.log(`Fetching flight schedule ${departureName} -> ${arrivalName}`);
      const response = await fetch(`${this.CHECK_FLIGHT_URL}/${departureId}/${arrivalId}`, {
        method: 'GET',
        headers: createJSONHeaders(this.headers)
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }
      
      const data = await response.json();

      // Use dates as they come from the API without year conversion
      const schedule = {
        from: Array.isArray(data.from) ? data.from : [],
        to: Array.isArray(data.to) ? data.to : []
      };
      
      // Persist schedule to database
      const routeId = await this.dataService.getOrCreateRoute(departureId, arrivalId, departureName, arrivalName);
      const allDates = Array.from(new Set([
        ...(Array.isArray(schedule.from) ? schedule.from : []),
        ...(Array.isArray(schedule.to) ? schedule.to : [])
      ]));
      await this.dataService.saveRouteSchedule(routeId, allDates);
      await this.dataService.updateRouteScheduleCheck(routeId);
      
      // Кешируем результат
      this.scheduleCache.set(cacheKey, schedule);
      
      return schedule;
    } catch (error) {
      console.error('Error checking flight schedule:', error);
      throw error;
    }
  }

  updateProgress(message, extra = {}) {
    // Проверяем, нужно ли обновлять счетчик прогресса
    const shouldUpdateCounter = 
      !extra.suppressCounterUpdate && 
      extra.checkCompleted === true;
    
    if (shouldUpdateCounter) {
      this.completedChecks++;
    }
    
    // Защита от переполнения счетчика
    if (this.completedChecks > this.totalChecks && this.totalChecks > 0) {
      this.completedChecks = this.totalChecks;
    }
    
    // Для логгирования на сервере
    if (message) {
      const routeInfo = this.formatRouteInfo(extra);
      const logMessage = routeInfo ? `${routeInfo}${message}` : message;
      console.log(logMessage);
    }
    
    // Если происходит смена состояния, обновляем текущее состояние
    if (extra.stateChange) {
      this.currentState = extra.state || this.currentState;
    }
    
    // Отправляем обновление клиенту с серверными данными о прогрессе
    this.options.onProgress({
      direction: extra.direction || 'forward',
      state: this.currentState,
      total: this.totalChecks,
      completed: this.completedChecks,
      percent: this.totalChecks > 0 ? Math.round((this.completedChecks / this.totalChecks) * 100) : 0,
      ...extra
    });
  }
  
  // Вспомогательный метод для форматирования информации о маршруте
  formatRouteInfo(extra) {
    if (!extra.date || !extra.direction) {
      return '';
    }
    
    const from = extra.direction === 'forward' ? 
      CITY_NAMES[this.options.departure] : CITY_NAMES[this.options.arrival];
    const to = extra.direction === 'forward' ? 
      CITY_NAMES[this.options.arrival] : CITY_NAMES[this.options.departure];
    
    // Возвращаем информацию только если оба города определены
    if (!from || !to) {
      return '';
    }
    
    return `[${extra.date} ${from}->${to}] `;
  }


  // Вспомогательный метод для обработки расписания
  processSchedule(schedule, startDate, endDate, direction) {
    const availableDates = new Set([
      ...(Array.isArray(schedule.from) ? schedule.from : []),
      ...(Array.isArray(schedule.to) ? schedule.to : [])
    ]);
    
    return Array.from(availableDates)
      .filter(date => date >= startDate && date <= endDate)
      .sort()
      .map(date => ({ date: new Date(date), direction }));
  }

  async check() {
    console.log('Acquiring session for check');
    const sessionParams = await this.getSessionCookies();
    
    const results = [];
    const directions = this.options.checkReturn ? ['forward', 'return'] : ['forward'];
    
    // 1. Get schedules
    const schedules = await this._getScheduleForDirections(directions);
    const startDate = formatDateSafe(this.options.startDate);
    const endDate = formatDateSafe(this.options.endDate);

    // 1.5. Prune stale records from DB based on fresh schedule data
    console.log('Pruning stale records from database...');
    await this._pruneStaleSchedulesFromDB(schedules, directions, startDate, endDate);
    
    // 2. Prepare tasks
    const allDatesToCheck = this._prepareTasks(schedules, startDate, endDate);
    
    // 3. Initialize counters and update progress
    this.resetCounters();
    this.totalChecks = allDatesToCheck.length;
    this.currentState = PROCESSING_STATES.CHECKING;
    this.updateProgress('Starting check...', {
      stateChange: true,
      state: PROCESSING_STATES.CHECKING,
      stateTitle: 'Checking tickets'
    });

    // 4. Process tasks with worker pool
    await this.processWithWorkerPool(allDatesToCheck, sessionParams, results);

    // 5. Finalize progress and return results
    this.currentState = PROCESSING_STATES.COMPLETED;
    this.updateProgress('Check completed', {
      stateChange: true,
      state: PROCESSING_STATES.COMPLETED,
      stateTitle: 'Check completed',
      total: this.totalChecks,
      completed: this.completedChecks
    });

    this.options.onResult(results);
    return results;
  }

  async _pruneStaleSchedulesFromDB(schedules, directions, startDate, endDate) {
    const syncPromises = schedules.map((schedule, index) => {
        const direction = directions[index];
        const departureId = direction === 'forward' ? this.options.departure : this.options.arrival;
        const arrivalId = direction === 'forward' ? this.options.arrival : this.options.departure;
        
        const validDates = new Set([
            ...(Array.isArray(schedule.from) ? schedule.from : []),
            ...(Array.isArray(schedule.to) ? schedule.to : [])
        ]);
        
        return this.dataService.pruneStaleSchedule(departureId, arrivalId, Array.from(validDates), startDate, endDate);
    });
    
    await Promise.all(syncPromises);
  }

  // New private method to get schedule for specified directions
  async _getScheduleForDirections(directions) {
    const schedulePromises = directions.map(direction => {
      const dep = direction === 'forward' ? this.options.departure : this.options.arrival;
      const arr = direction === 'forward' ? this.options.arrival : this.options.departure;
      return this.checkFlightSchedule(dep, arr);
    });
    return Promise.all(schedulePromises);
  }

  // New private method to prepare tasks for the worker pool
  _prepareTasks(schedules, startDate, endDate) {
    const allDatesToCheck = [];
    const directions = this.options.checkReturn ? ['forward', 'return'] : ['forward'];

    schedules.forEach((schedule, index) => {
      const direction = directions[index];
      const dates = this.processSchedule(schedule, startDate, endDate, direction);
      allDatesToCheck.push(...dates);
    });

    return allDatesToCheck;
  }

  // Process dates using optimized worker pool
  async processWithWorkerPool(allDatesToCheck, sessionParams, results) {
    const MAX_WORKERS = APP_SETTINGS.MAX_WORKERS;
    let currentIndex = 0;
    
    // Optimized worker using index instead of shift()
    const createWorker = async () => {
      while (currentIndex < allDatesToCheck.length) {
        const taskIndex = currentIndex++;
        if (taskIndex >= allDatesToCheck.length) break;
        
        const { date, direction } = allDatesToCheck[taskIndex];
        
        try {
          const result = await this.checkDate(date, direction, sessionParams);
          results.push(result);
        } catch (error) {
          console.error(`Error processing ${date}:`, error.message);
          // Continue with next task even if one fails
        }
      }
    };
    
    // Start workers and wait for completion
    const workers = Array.from({ length: Math.min(MAX_WORKERS, allDatesToCheck.length) }, createWorker);
    await Promise.all(workers);
    
    console.log(`✅ Completed processing ${allDatesToCheck.length} tasks with worker pool`);
  }

  // Вспомогательный метод для отправки формы выбора даты и получения ответа
  async submitDateForm(departure, arrival, dateStr, personCount, formBuildId, cookies, suppressLogs = false) {
    // Создаем параметры формы
    const body = new URLSearchParams({
      types: '0',
      departure,
      date_picker: dateStr,
      arrive: arrival,
      date_picker_arrive: dateStr,
      person_count: personCount,
      'person_types[adult]': personCount,
      op: '',
      form_build_id: formBuildId,
      form_id: 'form_select_date'
    });
    
    if (!suppressLogs) {
      console.log(`Submitting date selection form for ${dateStr}`);
    }
    const formResponse = await fetch(this.TICKETS_URL, {
      method: 'POST',
      body,
      headers: {
        ...this.headers,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cookie': cookies
      },
      redirect: 'manual'
    });
    
    // Обрабатываем cookies
    let sessionCookies = cookies;
    const newCookies = formResponse.headers.get('set-cookie');
    if (newCookies) {
      sessionCookies = newCookies;
    }
    
    if (!suppressLogs) {
      console.log(`Fetching flight selection form for ${dateStr}`);
    }
    const flightsFormResponse = await fetch(`${this.BASE_URL}/en/flights-form`, {
      method: 'GET',
      headers: {
        ...this.headers,
        'Cookie': sessionCookies,
        'Referer': this.TICKETS_URL
      }
    });
    
    const txt = await flightsFormResponse.text();
    
    let flightTime = '';
    const hasTickets = txt.includes('Choose Flight');

    // --- BEGIN TIME EXTRACTION (conditional) ---
    if (hasTickets) {
      const $ = cheerio.load(txt);
      // Ищем первый элемент с классом 'flight-dates', так как на странице может быть несколько (туда/обратно)
      const flightDatesSpan = $('span.flight-dates').first(); 
      if (flightDatesSpan.length) {
        flightDatesSpan.contents().each((i, node) => {
          // Время является текстовым узлом, следующим за <span class="flight-item-small">
          if (node.type === 'text' && $(node).prev().is('span.flight-item-small')) {
            const timeText = $(node).text().trim();
            // Проверяем, похож ли текст на время (например, HH:MM)
            if (/^\d{1,2}:\d{2}$/.test(timeText)) {
              flightTime = timeText;
              return false; // Прерываем цикл, так как время найдено
            }
          }
        });
      }
    }
    // --- END TIME EXTRACTION ---
    
    return { 
      // text: txt, // Removed, not used outside this function after time extraction
      hasTickets,
      cookies: sessionCookies,
      flightTime
    };
  }

  // Create ticket check result object
  createTicketResult(dateStr, direction, hasTickets, departureName, arrivalName, bookingParams, count = '', time = '', formBuildId = null, error = null) {
    return {
      date: dateStr,
      direction,
      hasTickets,
      departureName,
      arrivalName,
      bookingParams,
      count,
      time,
      formBuildId,
      ...(error && { error })
    };
  }

  // Send notification about check result
  notifyTicketCheckResult(dateStr, formattedDate, hasTickets, direction, departureName, arrivalName, bookingParams, count, time, formBuildId, error = null) {
    const progressParams = { 
      date: formattedDate, 
      direction,
      state: this.currentState,
      hasTickets: error ? false : hasTickets,
      bookingParams,
      count,
      time,
      formBuildId,
      lastChecked: new Date().toISOString(),  // Add current time as last checked
      checkCompleted: true  // Flag indicating this date check is fully completed
    };
    
    const message = error 
      ? `Error checking ${dateStr}: ${error}`
      : `${hasTickets ? '✅' : '❌'} ${departureName} → ${arrivalName} ${dateStr}: ${hasTickets ? 'tickets available' : 'no tickets'}`;
    
    this.updateProgress(message, progressParams);
  }

  async checkDate(date, direction = 'forward', sessionParams = null) {
    const departure = direction === 'forward' ? this.options.departure : this.options.arrival;
    const arrival = direction === 'forward' ? this.options.arrival : this.options.departure;
    const departureName = CITY_NAMES[departure] || departure;
    const arrivalName = CITY_NAMES[arrival] || arrival;
    const dateStr = toUSDate(date);
    // Use consistent date format without timezone issues
    const formattedDate = formatDateSafe(date);
    
    this.updateProgress(`Checking ${departureName} → ${arrivalName} ${dateStr}`, { 
      date: formattedDate, 
      hasTickets: null,
      direction
    });
    
    try {
      console.log(`🔄 Checking tickets for ${dateStr} ${direction === 'forward' ? 'forward' : 'return'}`);
      
      const { cookies, formBuildId } = sessionParams || await this.getSessionCookies();
      const checkResult = await this.executeCheckByMode(departure, arrival, dateStr, formBuildId, cookies, direction);
      
      // Save result to database
      try {
        const routeId = await this.dataService.getOrCreateRoute(departure, arrival, departureName, arrivalName);
        await this.dataService.saveTicketCheck(routeId, formattedDate, {
          hasTickets: checkResult.hasTickets,
          count: checkResult.count,
          time: checkResult.flightTime,
          formBuildId: formBuildId,
          bookingParams: {}
        });
      } catch (dbError) {
        console.error('Error saving to database:', dbError);
      }
      
      this.notifyTicketCheckResult(dateStr, formattedDate, checkResult.hasTickets, direction, departureName, arrivalName, {}, checkResult.count, checkResult.flightTime, formBuildId);
      return this.createTicketResult(dateStr, direction, checkResult.hasTickets, departureName, arrivalName, {}, checkResult.count, checkResult.flightTime, formBuildId);
    } catch (error) {
      // Save error to database
      try {
        const routeId = await this.dataService.getOrCreateRoute(departure, arrival, departureName, arrivalName);
        await this.dataService.saveTicketCheck(routeId, formattedDate, {
          hasTickets: false,
          count: 0,
          time: '',
          formBuildId: null,
          bookingParams: null,
          error: error.message
        });
      } catch (dbError) {
        console.error('Error saving error to database:', dbError);
      }
      
      this.notifyTicketCheckResult(dateStr, formattedDate, false, direction, departureName, arrivalName, null, '', '', null, error.message);
      return this.createTicketResult(dateStr, direction, false, departureName, arrivalName, null, '', '', null, error.message);
    }
  }

  async executeCheckByMode(departure, arrival, dateStr, formBuildId, cookies, direction) {
    switch (this.options.checkMode) {
      case CHECK_MODES.AVAILABILITY:
        return this.checkAvailability(departure, arrival, dateStr, formBuildId, cookies);
      case CHECK_MODES.FIND_MAX:
        return this.checkMaxTickets(departure, arrival, dateStr, formBuildId, cookies, direction);
      case CHECK_MODES.EXACT_AMOUNT:
        return this.checkExactAmount(departure, arrival, dateStr, formBuildId, cookies);
      default:
        throw new Error(`Unknown check mode: ${this.options.checkMode}`);
    }
  }

  async checkAvailability(departure, arrival, dateStr, formBuildId, cookies) {
    const result = await this.submitDateForm(departure, arrival, dateStr, this.options.adultCount, formBuildId, cookies);
    return {
      hasTickets: result.hasTickets,
      flightTime: result.flightTime || '',
      count: result.hasTickets ? this.options.adultCount.toString() : '0'
    };
  }

  async checkMaxTickets(departure, arrival, dateStr, formBuildId, cookies, direction) {
    // Use original date format for progress updates to avoid timezone issues
    const formattedDate = convertDateFormat(dateStr);
    
    // Send initial checking status  
    this.updateProgress(`Checking availability for ${dateStr}`, { 
      date: formattedDate, 
      hasTickets: null,
      direction,
      checkingMax: true
    });
    
    const initialResult = await this.submitDateForm(departure, arrival, dateStr, 1, formBuildId, cookies);
    
    if (!initialResult.hasTickets) {
      return { hasTickets: false, flightTime: initialResult.flightTime || '', count: '0' };
    }

    // Send searching status - tickets found, now determining max
    this.updateProgress(`Determining max tickets for ${dateStr}`, { 
      date: formattedDate, 
      hasTickets: true,
      direction,
      checkingMax: true
    });

    const count = await this.determineMaxTickets(departure, arrival, dateStr, formBuildId, direction, { cookies, formBuildId });
    return {
      hasTickets: parseInt(count, 10) > 0,
      flightTime: initialResult.flightTime || '',
      count: count.toString()
    };
  }

  async checkExactAmount(departure, arrival, dateStr, formBuildId, cookies) {
    const exactAmount = this.options.exactAmount;
    const exactResult = await this.submitDateForm(departure, arrival, dateStr, exactAmount, formBuildId, cookies);
    
    if (exactResult.hasTickets) {
      return { hasTickets: true, flightTime: exactResult.flightTime || '', count: `${exactAmount}+` };
    }

    const anyTicketResult = await this.submitDateForm(departure, arrival, dateStr, 1, formBuildId, cookies);
    return {
      hasTickets: anyTicketResult.hasTickets,
      flightTime: anyTicketResult.flightTime || exactResult.flightTime || '',
      count: anyTicketResult.hasTickets ? '1+' : '0'
    };
  }

  // Метод для выполнения бинарного поиска максимального числа билетов
  async binarySearchTickets(departure, arrival, dateStr, formBuildId, direction, sessionParams, low, high, bestFound) {
    let iterationCount = 0;
    const maxIterations = Math.ceil(Math.log2(high - low + 1)) + 1;
    
    while (low <= high) {
      iterationCount++;
      const mid = Math.floor((low + high) / 2);
      
      if (iterationCount === 1 || iterationCount % 3 === 0 || iterationCount === maxIterations) {
        console.log(`Binary search: checking ${mid} tickets (range ${low}-${high}) for ${dateStr} [${iterationCount}/${maxIterations}]`);
      }
      
      // Convert MM/DD/YYYY to YYYY-MM-DD format consistently
      const formattedDate = convertDateFormat(dateStr);
      
      this.updateProgress(`Checking ${mid} tickets`, { 
        date: formattedDate, 
        hasTickets: true,
        direction: direction,
        searchRange: `${low}-${high}`,
        checkingMax: true
      });
      
      const hasTickets = await this.checkTicketsForCount(
        departure, arrival, dateStr, formBuildId, mid, sessionParams
      );
      
      if (hasTickets) {
        bestFound = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    
    return bestFound;
  }

  // New method to determine maximum number of tickets available
  async determineMaxTickets(departure, arrival, dateStr, formBuildId, direction, sessionParams = null) {
    const MAX_TICKETS = APP_SETTINGS.MAX_TICKETS;
    const COMMON_MAX = APP_SETTINGS.COMMON_MAX;
    
    try {
      console.log(`Determining max tickets for ${dateStr} (${direction})`);
      
      const cacheKey = `max-${departure}-${arrival}-${dateStr}`;
      if (this.quantityCache.has(cacheKey)) {
        return this.quantityCache.get(cacheKey);
      }
      
      // We know at least 1 ticket is available from checkMaxTickets.
      let bestFound = 1;
      
      // Первый этап поиска (обычный диапазон)
      bestFound = await this.binarySearchTickets(
        departure, arrival, dateStr, formBuildId, direction, sessionParams, 2, COMMON_MAX, bestFound
      );
      
      if (bestFound === COMMON_MAX) {
        console.log(`Checking extended range (${bestFound}-${MAX_TICKETS}) for ${dateStr}`);
        
        // Convert MM/DD/YYYY to YYYY-MM-DD format consistently
        const formattedDate = convertDateFormat(dateStr);
        
        this.updateProgress(`Checking higher ticket quantities...`, { 
          date: formattedDate, 
          hasTickets: true,
          direction: direction,
          searchRange: `${bestFound}-${MAX_TICKETS}`,
          checkingMax: true
        });
        
        // Второй этап поиска (расширенный диапазон)
        bestFound = await this.binarySearchTickets(
          departure, arrival, dateStr, formBuildId, direction, sessionParams, COMMON_MAX + 1, MAX_TICKETS, bestFound
        );
      }
      
      this.quantityCache.set(cacheKey, bestFound);
      return bestFound;
    } catch (error) {
      console.error(`Error determining max tickets for ${dateStr}:`, error);
      return 1;
    }
  }
  
  // Helper method to check if tickets are available for a specific passenger count
  async checkTicketsForCount(departure, arrival, dateStr, formBuildId, adultCount, sessionParams = null) {
    const cacheKey = `${departure}-${arrival}-${dateStr}-${adultCount}`;
    
    if (this.quantityCache.has(cacheKey)) {
      return this.quantityCache.get(cacheKey);
    }
    
    try {
      const { cookies } = sessionParams || await this.getSessionCookies();
      
      // Используем общий метод для отправки формы с подавлением логов при поиске максимума
      const { hasTickets } = await this.submitDateForm(
        departure, arrival, dateStr, adultCount, formBuildId, cookies, true // suppressLogs = true
      );
      
      this.quantityCache.set(cacheKey, hasTickets);
      return hasTickets;
    } catch (error) {
      console.error(`Error checking ${adultCount} tickets: ${error.message}`);
      return false;
    }
  }

  async getSavedTicketData(startDate, endDate) {
    const departure = this.options.departure;
    const arrival = this.options.arrival;
    const startDateStr = formatDateSafe(startDate);
    const endDateStr = formatDateSafe(endDate);
    
    try {
      const savedData = await this.dataService.getTicketChecks(departure, arrival, startDateStr, endDateStr);
      return savedData;
    } catch (error) {
      console.error('Error getting saved ticket data:', error);
      return [];
    }
  }

  async cleanupOldData(daysToKeep = 60) {
    try {
      const deletedCount = await this.dataService.cleanupOldData(daysToKeep);
      console.log(`Cleaned up ${deletedCount} old records`);
      return deletedCount;
    } catch (error) {
      console.error('Error cleaning up old data:', error);
      return 0;
    }
  }

  static getCities() {
    return CITIES;
  }
}

module.exports = TicketChecker;