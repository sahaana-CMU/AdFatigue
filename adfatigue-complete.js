// ==================== PACKAGE.JSON ====================
// package.json
{
  "name": "adfatigue-agent",
  "version": "1.0.0",
  "description": "AI Agent for detecting ad fatigue and optimizing ad relevance",
  "main": "server.js",
  "scripts": {
    "start": "node server.js",
    "dev": "nodemon server.js",
    "test": "jest"
  },
  "dependencies": {
    "express": "^4.18.2",
    "axios": "^1.6.0",
    "lodash": "^4.17.21",
    "moment": "^2.29.4",
    "redis": "^4.6.0",
    "mongodb": "^6.3.0",
    "node-cron": "^3.0.3",
    "@tensorflow/tfjs-node": "^4.15.0",
    "cors": "^2.8.5",
    "helmet": "^7.1.0",
    "rate-limiter-flexible": "^3.0.8",
    "socket.io": "^4.7.4",
    "uuid": "^9.0.1"
  },
  "devDependencies": {
    "nodemon": "^3.0.2",
    "jest": "^29.7.0"
  }
}

// ==================== DATA COLLECTION AGENT ====================
// agents/DataCollectionAgent.js
const { v4: uuidv4 } = require('uuid');
const moment = require('moment');

class DataCollectionAgent {
  constructor(database) {
    this.db = database;
    this.deviceMetrics = new Map();
    this.adExposures = new Map();
    this.userSessions = new Map();
  }

  async collectDeviceUsage(userId, deviceData) {
    try {
      const sessionId = uuidv4();
      const timestamp = moment().toISOString();
      
      const metrics = {
        userId,
        sessionId,
        screenTime: deviceData.screenTime || 0,
        appSwitches: deviceData.appSwitches || 0,
        sessionDuration: deviceData.sessionDuration || 0,
        deviceType: deviceData.deviceType || 'unknown',
        batteryLevel: deviceData.batteryLevel || 100,
        networkType: deviceData.networkType || 'wifi',
        timestamp,
        hour: moment().hour(),
        dayOfWeek: moment().day()
      };

      // Store in memory for quick access
      this.deviceMetrics.set(userId, metrics);
      
      // Persist to database
      await this.db.collection('device_metrics').insertOne(metrics);
      
      // Update user session tracking
      this.updateUserSession(userId, metrics);
      
      return metrics;
    } catch (error) {
      console.error('Error collecting device usage:', error);
      throw error;
    }
  }

  async trackAdExposure(userId, adId, exposureType, metadata = {}) {
    try {
      const timestamp = moment().toISOString();
      const exposureKey = `${userId}_${adId}`;
      
      // Get existing exposure data
      let exposureData = this.adExposures.get(exposureKey) || {
        userId,
        adId,
        views: 0,
        clicks: 0,
        dismissals: 0,
        dwellTime: 0,
        firstSeen: timestamp,
        lastSeen: timestamp,
        exposureHistory: []
      };

      // Update based on exposure type
      switch (exposureType) {
        case 'view':
          exposureData.views++;
          break;
        case 'click':
          exposureData.clicks++;
          break;
        case 'dismiss':
          exposureData.dismissals++;
          break;
        case 'dwell':
          exposureData.dwellTime += metadata.duration || 0;
          break;
      }

      exposureData.lastSeen = timestamp;
      exposureData.exposureHistory.push({
        type: exposureType,
        timestamp,
        metadata
      });

      // Keep only last 100 exposures for memory efficiency
      if (exposureData.exposureHistory.length > 100) {
        exposureData.exposureHistory = exposureData.exposureHistory.slice(-100);
      }

      this.adExposures.set(exposureKey, exposureData);
      
      // Persist to database
      await this.db.collection('ad_exposures').updateOne(
        { userId, adId },
        { $set: exposureData },
        { upsert: true }
      );

      return exposureData;
    } catch (error) {
      console.error('Error tracking ad exposure:', error);
      throw error;
    }
  }

  updateUserSession(userId, metrics) {
    const currentSession = this.userSessions.get(userId) || {
      startTime: moment(),
      totalScreenTime: 0,
      totalSwitches: 0,
      sessionCount: 0
    };

    currentSession.totalScreenTime += metrics.screenTime;
    currentSession.totalSwitches += metrics.appSwitches;
    currentSession.sessionCount++;
    currentSession.lastActivity = moment();

    this.userSessions.set(userId, currentSession);
  }

  async getUserDeviceProfile(userId) {
    try {
      // Get recent device metrics from database
      const recentMetrics = await this.db.collection('device_metrics')
        .find({ userId })
        .sort({ timestamp: -1 })
        .limit(50)
        .toArray();

      if (recentMetrics.length === 0) {
        return null;
      }

      // Calculate usage patterns
      const avgScreenTime = recentMetrics.reduce((sum, m) => sum + m.screenTime, 0) / recentMetrics.length;
      const avgSwitches = recentMetrics.reduce((sum, m) => sum + m.appSwitches, 0) / recentMetrics.length;
      const peakHours = this.calculatePeakUsageHours(recentMetrics);
      const preferredDevice = this.getMostUsedDevice(recentMetrics);

      return {
        userId,
        avgScreenTime,
        avgSwitches,
        peakHours,
        preferredDevice,
        totalSessions: recentMetrics.length,
        lastActive: recentMetrics[0].timestamp
      };
    } catch (error) {
      console.error('Error getting user device profile:', error);
      return null;
    }
  }

  calculatePeakUsageHours(metrics) {
    const hourCounts = {};
    metrics.forEach(m => {
      hourCounts[m.hour] = (hourCounts[m.hour] || 0) + 1;
    });

    return Object.entries(hourCounts)
      .sort(([,a], [,b]) => b - a)
      .slice(0, 3)
      .map(([hour]) => parseInt(hour));
  }

  getMostUsedDevice(metrics) {
    const deviceCounts = {};
    metrics.forEach(m => {
      deviceCounts[m.deviceType] = (deviceCounts[m.deviceType] || 0) + 1;
    });

    return Object.entries(deviceCounts)
      .sort(([,a], [,b]) => b - a)[0][0];
  }
}

// ==================== FATIGUE ANALYSIS AGENT ====================
// agents/FatigueAnalysisAgent.js
const moment = require('moment');

class FatigueAnalysisAgent {
  constructor(dataAgent) {
    this.dataAgent = dataAgent;
    this.fatigueCache = new Map();
  }

  async calculateFatigueScore(userId, adId) {
    try {
      const cacheKey = `${userId}_${adId}`;
      
      // Check cache first (valid for 5 minutes)
      const cached = this.fatigueCache.get(cacheKey);
      if (cached && moment().diff(cached.timestamp, 'minutes') < 5) {
        return cached.score;
      }

      const exposureData = this.dataAgent.adExposures.get(cacheKey);
      const deviceProfile = await this.dataAgent.getUserDeviceProfile(userId);

      if (!exposureData) {
        const freshScore = {
          score: 0,
          level: 'fresh',
          recommendation: 'continue_serving',
          factors: { frequency: 0, recency: 0, engagement: 0, device: 0 }
        };
        
        this.fatigueCache.set(cacheKey, {
          score: freshScore,
          timestamp: moment()
        });
        
        return freshScore;
      }

      // Calculate individual fatigue factors
      const frequencyScore = this.calculateFrequencyFatigue(exposureData);
      const recencyScore = this.calculateRecencyFatigue(exposureData);
      const engagementScore = this.calculateEngagementDecay(exposureData);
      const deviceScore = this.calculateDeviceFatigue(deviceProfile);

      // Weighted fatigue score (0-100)
      const totalScore = Math.min(100, 
        (frequencyScore * 0.35) + 
        (recencyScore * 0.25) + 
        (engagementScore * 0.30) + 
        (deviceScore * 0.10)
      );

      const fatigueAnalysis = {
        score: Math.round(totalScore),
        level: this.getFatigueLevel(totalScore),
        recommendation: this.getRecommendation(totalScore),
        factors: {
          frequency: frequencyScore,
          recency: recencyScore,
          engagement: engagementScore,
          device: deviceScore
        },
        exposureData: {
          views: exposureData.views,
          clicks: exposureData.clicks,
          ctr: exposureData.clicks / Math.max(1, exposureData.views),
          lastSeen: exposureData.lastSeen
        }
      };

      // Cache the result
      this.fatigueCache.set(cacheKey, {
        score: fatigueAnalysis,
        timestamp: moment()
      });

      return fatigueAnalysis;
    } catch (error) {
      console.error('Error calculating fatigue score:', error);
      return {
        score: 50,
        level: 'medium',
        recommendation: 'monitor_closely',
        error: error.message
      };
    }
  }

  calculateFrequencyFatigue(exposureData) {
    const views = exposureData.views;
    
    // Exponential increase in fatigue with frequency
    if (views <= 2) return 0;
    if (views <= 5) return 20;
    if (views <= 10) return 40;
    if (views <= 15) return 60;
    if (views <= 25) return 80;
    return 100;
  }

  calculateRecencyFatigue(exposureData) {
    const hoursSinceLastSeen = moment().diff(moment(exposureData.lastSeen), 'hours');
    
    // More recent = higher fatigue
    if (hoursSinceLastSeen >= 48) return 0;
    if (hoursSinceLastSeen >= 24) return 10;
    if (hoursSinceLastSeen >= 12) return 20;
    if (hoursSinceLastSeen >= 6) return 40;
    if (hoursSinceLastSeen >= 2) return 60;
    return 80;
  }

  calculateEngagementDecay(exposureData) {
    const { views, clicks, dismissals } = exposureData;
    
    if (views === 0) return 0;
    
    const ctr = clicks / views;
    const dismissalRate = dismissals / views;
    
    // High dismissal rate increases fatigue
    const dismissalFatigue = Math.min(50, dismissalRate * 100);
    
    // Low CTR increases fatigue
    const ctrFatigue = Math.max(0, 50 - (ctr * 200));
    
    return dismissalFatigue + ctrFatigue;
  }

  calculateDeviceFatigue(deviceProfile) {
    if (!deviceProfile) return 0;
    
    // High screen time and app switching indicates user fatigue
    const screenTimeFactor = Math.min(30, deviceProfile.avgScreenTime / 60); // hours to 30 max
    const switchingFactor = Math.min(20, deviceProfile.avgSwitches / 10); // switches to 20 max
    
    return screenTimeFactor + switchingFactor;
  }

  getFatigueLevel(score) {
    if (score < 20) return 'fresh';
    if (score < 40) return 'low';
    if (score < 60) return 'medium';
    if (score < 80) return 'high';
    return 'critical';
  }

  getRecommendation(score) {
    if (score < 20) return 'continue_serving';
    if (score < 40) return 'maintain_frequency';
    if (score < 60) return 'reduce_frequency';
    if (score < 80) return 'rotate_creative';
    return 'pause_campaign';
  }

  async predictFatigueIncrease(userId, adId, hoursAhead = 24) {
    try {
      const current = await this.calculateFatigueScore(userId, adId);
      const exposureData = this.dataAgent.adExposures.get(`${userId}_${adId}`);
      
      if (!exposureData) return current;

      // Simple prediction based on current trend
      const recentExposures = exposureData.exposureHistory
        .filter(h => moment().diff(moment(h.timestamp), 'hours') <= 24)
        .length;

      const projectedExposures = Math.ceil(recentExposures * (hoursAhead / 24));
      const futureViews = exposureData.views + projectedExposures;
      
      // Create mock future exposure data
      const futureExposureData = {
        ...exposureData,
        views: futureViews
      };

      const futureFrequencyScore = this.calculateFrequencyFatigue(futureExposureData);
      const futureScore = Math.min(100, 
        (futureFrequencyScore * 0.35) + 
        (current.factors.recency * 0.25) + 
        (current.factors.engagement * 0.30) + 
        (current.factors.device * 0.10)
      );

      return {
        currentScore: current.score,
        predictedScore: Math.round(futureScore),
        hoursAhead,
        riskLevel: futureScore > 80 ? 'high' : futureScore > 60 ? 'medium' : 'low'
      };
    } catch (error) {
      console.error('Error predicting fatigue increase:', error);
      return null;
    }
  }
}

// ==================== RELEVANCE AGENT ====================
// agents/RelevanceAgent.js
class RelevanceAgent {
  constructor(dataAgent) {
    this.dataAgent = dataAgent;
    this.userProfiles = new Map();
    this.adDatabase = new Map();
    this.contextWeights = {
      temporal: 0.25,
      device: 0.20,
      behavioral: 0.30,
      demographic: 0.25
    };
  }

  async calculateRelevanceScore(userId, adId, context) {
    try {
      const userProfile = await this.getUserProfile(userId);
      const adMetadata = this.getAdMetadata(adId);
      
      const temporalScore = this.calculateTemporalRelevance(context, adMetadata);
      const deviceScore = this.calculateDeviceRelevance(context, adMetadata);
      const behavioralScore = this.calculateBehavioralRelevance(userProfile, adMetadata);
      const demographicScore = this.calculateDemographicRelevance(userProfile, adMetadata);

      const overallScore = (
        temporalScore * this.contextWeights.temporal +
        deviceScore * this.contextWeights.device +
        behavioralScore * this.contextWeights.behavioral +
        demographicScore * this.contextWeights.demographic
      );

      return {
        overall: Math.round(overallScore),
        breakdown: {
          temporal: temporalScore,
          device: deviceScore,
          behavioral: behavioralScore,
          demographic: demographicScore
        },
        confidence: this.calculateConfidence(userProfile, adMetadata)
      };
    } catch (error) {
      console.error('Error calculating relevance score:', error);
      return {
        overall: 50,
        breakdown: { temporal: 50, device: 50, behavioral: 50, demographic: 50 },
        confidence: 'low',
        error: error.message
      };
    }
  }

  async getUserProfile(userId) {
    if (this.userProfiles.has(userId)) {
      return this.userProfiles.get(userId);
    }

    const deviceProfile = await this.dataAgent.getUserDeviceProfile(userId);
    const interactionHistory = await this.getUserInteractionHistory(userId);
    
    const profile = {
      userId,
      devicePreferences: deviceProfile,
      interests: this.extractInterests(interactionHistory),
      behaviorPatterns: this.extractBehaviorPatterns(interactionHistory),
      demographics: this.inferDemographics(deviceProfile, interactionHistory),
      lastUpdated: moment().toISOString()
    };

    this.userProfiles.set(userId, profile);
    return profile;
  }

  async getUserInteractionHistory(userId) {
    try {
      const history = await this.dataAgent.db.collection('ad_exposures')
        .find({ userId })
        .sort({ lastSeen: -1 })
        .limit(100)
        .toArray();
      
      return history;
    } catch (error) {
      console.error('Error getting interaction history:', error);
      return [];
    }
  }

  getAdMetadata(adId) {
    // In a real system, this would fetch from ad database
    return this.adDatabase.get(adId) || {
      adId,
      category: 'general',
      targetAgeRange: [18, 65],
      targetDevices: ['mobile', 'desktop'],
      targetTimes: [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      keywords: [],
      creativeType: 'banner'
    };
  }

  calculateTemporalRelevance(context, adMetadata) {
    const currentHour = moment().hour();
    const dayOfWeek = moment().day();
    
    let score = 50; // Base score
    
    // Time of day relevance
    if (adMetadata.targetTimes && adMetadata.targetTimes.includes(currentHour)) {
      score += 25;
    }
    
    // Weekend vs weekday relevance
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    if (adMetadata.weekendTarget === isWeekend) {
      score += 25;
    }
    
    return Math.min(100, score);
  }

  calculateDeviceRelevance(context, adMetadata) {
    if (!context.device || !adMetadata.targetDevices) {
      return 50;
    }
    
    const deviceMatch = adMetadata.targetDevices.includes(context.device);
    return deviceMatch ? 100 : 25;
  }

  calculateBehavioralRelevance(userProfile, adMetadata) {
    if (!userProfile || !userProfile.interests) {
      return 50;
    }
    
    const interestMatch = this.calculateInterestAlignment(
      userProfile.interests, 
      adMetadata.keywords || []
    );
    
    const behaviorMatch = this.calculateBehaviorAlignment(
      userProfile.behaviorPatterns,
      adMetadata.category
    );
    
    return (interestMatch + behaviorMatch) / 2;
  }

  calculateDemographicRelevance(userProfile, adMetadata) {
    if (!userProfile || !userProfile.demographics) {
      return 50;
    }
    
    let score = 50;
    
    // Age relevance
    const userAge = userProfile.demographics.estimatedAge;
    if (userAge && adMetadata.targetAgeRange) {
      const [minAge, maxAge] = adMetadata.targetAgeRange;
      if (userAge >= minAge && userAge <= maxAge) {
        score += 25;
      }
    }
    
    // Location relevance (if available)
    if (userProfile.demographics.location && adMetadata.geoTargets) {
      const locationMatch = adMetadata.geoTargets.includes(
        userProfile.demographics.location
      );
      if (locationMatch) score += 25;
    }
    
    return Math.min(100, score);
  }

  extractInterests(interactionHistory) {
    const categoryCount = {};
    
    interactionHistory.forEach(interaction => {
      const category = this.getAdMetadata(interaction.adId).category;
      categoryCount[category] = (categoryCount[category] || 0) + interaction.clicks;
    });
    
    return Object.entries(categoryCount)
      .sort(([,a], [,b]) => b - a)
      .slice(0, 5)
      .map(([category]) => category);
  }

  extractBehaviorPatterns(interactionHistory) {
    const patterns = {
      clickThroughRate: 0,
      averageDwellTime: 0,
      preferredAdTypes: [],
      activeHours: []
    };
    
    if (interactionHistory.length > 0) {
      const totalViews = interactionHistory.reduce((sum, h) => sum + h.views, 0);
      const totalClicks = interactionHistory.reduce((sum, h) => sum + h.clicks, 0);
      patterns.clickThroughRate = totalViews > 0 ? totalClicks / totalViews : 0;
    }
    
    return patterns;
  }

  inferDemographics(deviceProfile, interactionHistory) {
    // Simple demographic inference based on usage patterns
    const demographics = {
      estimatedAge: null,
      location: null,
      interests: []
    };
    
    if (deviceProfile) {
      // Rough age estimation based on usage patterns
      if (deviceProfile.avgScreenTime > 8) {
        demographics.estimatedAge = Math.random() > 0.5 ? 25 : 35; // Heavy users tend to be younger
      } else {
        demographics.estimatedAge = Math.random() > 0.5 ? 35 : 45;
      }
    }
    
    return demographics;
  }

  calculateInterestAlignment(userInterests, adKeywords) {
    if (!userInterests.length || !adKeywords.length) return 50;
    
    const matches = userInterests.filter(interest => 
      adKeywords.some(keyword => 
        keyword.toLowerCase().includes(interest.toLowerCase()) ||
        interest.toLowerCase().includes(keyword.toLowerCase())
      )
    );
    
    return Math.min(100, (matches.length / userInterests.length) * 100);
  }

  calculateBehaviorAlignment(behaviorPatterns, adCategory) {
    if (!behaviorPatterns) return 50;
    
    // High CTR users get higher scores for engaging ad types
    const baseBehaviorScore = behaviorPatterns.clickThroughRate * 100;
    
    // Category-specific adjustments
    const categoryBoost = behaviorPatterns.preferredAdTypes.includes(adCategory) ? 25 : 0;
    
    return Math.min(100, baseBehaviorScore + categoryBoost);
  }

  calculateConfidence(userProfile, adMetadata) {
    const profileCompleteness = this.getProfileCompleteness(userProfile);
    const adDataQuality = this.getAdDataQuality(adMetadata);
    
    const overallConfidence = (profileCompleteness + adDataQuality) / 2;
    
    if (overallConfidence > 0.8) return 'high';
    if (overallConfidence > 0.5) return 'medium';
    return 'low';
  }

  getProfileCompleteness(userProfile) {
    if (!userProfile) return 0;
    
    let completeness = 0;
    const fields = ['devicePreferences', 'interests', 'behaviorPatterns', 'demographics'];
    
    fields.forEach(field => {
      if (userProfile[field] && Object.keys(userProfile[field]).length > 0) {
        completeness += 0.25;
      }
    });
    
    return completeness;
  }

  getAdDataQuality(adMetadata) {
    if (!adMetadata) return 0;
    
    let quality = 0;
    const fields = ['category', 'targetAgeRange', 'targetDevices', 'keywords'];
    
    fields.forEach(field => {
      if (adMetadata[field] && 
          (Array.isArray(adMetadata[field]) ? adMetadata[field].length > 0 : true)) {
        quality += 0.25;
      }
    });
    
    return quality;
  }

  // Method to register ad metadata
  registerAd(adId, metadata) {
    this.adDatabase.set(adId, {
      adId,
      ...metadata,
      registeredAt: moment().toISOString()
    });
  }
}

// ==================== DECISION ENGINE AGENT ====================
// agents/DecisionEngineAgent.js
class DecisionEngineAgent {
  constructor(database) {
    this.db = database;
    this.dataAgent = new DataCollectionAgent(database);
    this.fatigueAgent = new FatigueAnalysisAgent(this.dataAgent);
    this.relevanceAgent = new RelevanceAgent(this.dataAgent);
    this.decisionHistory = new Map();
    this.performanceMetrics = {
      totalDecisions: 0,
      servedAds: 0,
      blockedAds: 0,
      averageRelevanceScore: 0,
      averageFatigueScore: 0
    };
  }

  async shouldServeAd(userId, adId, context) {
    try {
      const startTime = Date.now();
      
      // Get fatigue analysis
      const fatigueAnalysis = await this.fatigueAgent.calculateFatigueScore(userId, adId);
      
      // Get relevance analysis
      const relevanceAnalysis = await this.relevanceAgent.calculateRelevanceScore(
        userId, adId, context
      );
      
      // Make serving decision
      const decision = this.makeServingDecision(fatigueAnalysis, relevanceAnalysis, context);
      
      // Add performance metadata
      decision.processingTime = Date.now() - startTime;
      decision.userId = userId;
      decision.adId = adId;
      decision.timestamp = moment().toISOString();
      
      // Log decision for learning and analytics
      await this.logDecision(decision, fatigueAnalysis, relevanceAnalysis, context);
      
      // Update performance metrics
      this.updatePerformanceMetrics(decision, fatigueAnalysis, relevanceAnalysis);
      
      return decision;
    } catch (error) {
      console.error('Decision engine error:', error);
      return {
        serve: false,
        reason: 'system_error',
        error: error.message,
        fallbackRecommendation: 'retry_later'
      };
    }
  }

  makeServingDecision(fatigueAnalysis, relevanceAnalysis, context) {
    const fatigueScore = fatigueAnalysis.score;
    const relevanceScore = relevanceAnalysis.overall;
    const confidence = relevanceAnalysis.confidence;
    
    // Decision matrix based on fatigue and relevance
    const decision = {
      fatigueScore,
      relevanceScore,
      confidence,
      factors: {
        fatigue: fatigueAnalysis,
        relevance: relevanceAnalysis
      }
    };
    
    // High fatigue cases
    if (fatigueScore >= 80) {
      decision.serve = false;
      decision.reason = 'critical_fatigue';
      decision.recommendation = fatigueAnalysis.recommendation;
      decision.alternativeStrategy = this.suggestAlternativeStrategy(fatigueAnalysis, relevanceAnalysis);
      return decision;
    }
    
    // Medium-high fatigue with low relevance
    if (fatigueScore >= 60 && relevanceScore < 40) {
      decision.serve = false;
      decision.reason = 'high_fatigue_low_relevance';
      decision.recommendation = 'find_better_match';
      decision.alternativeStrategy = this.suggestAlternativeStrategy(fatigueAnalysis, relevanceAnalysis);
      return decision;
    }
    
    // High relevance can overcome medium fatigue
    if (relevanceScore >= 80 && fatigueScore < 70) {
      decision.serve = true;
      decision.reason = 'high_relevance_override';
      decision.serveConfidence = Math.min(95, relevanceScore - (fatigueScore * 0.3));
      return decision;
    }
    
    // Standard decision logic
    const adjustedThreshold = Math.max(30, 70 - (relevanceScore * 0.4));
    
    if (fatigueScore < adjustedThreshold) {
      decision.serve = true;
      decision.reason = 'optimal_conditions';
      decision.serveConfidence = Math.min(100, 
        (relevanceScore * 0.7) + ((100 - fatigueScore) * 0.3)
      );
    } else {
      decision.serve = false;
      decision.reason = 'moderate_fatigue';
      decision.recommendation = fatigueAnalysis.recommendation;
      decision.alternativeStrategy = this.suggestAlternativeStrategy(fatigueAnalysis, relevanceAnalysis);
    }
    
    return decision;
  }

  suggestAlternativeStrategy(fatigueAnalysis, relevanceAnalysis) {
    const strategies = [];
    
    // Based on fatigue level
    switch (fatigueAnalysis.level) {
      case 'high':
      case 'critical':
        strategies.push('pause_campaign_24h');
        strategies.push('rotate_creative');
        strategies.push('try_different_format');
        break;
      case 'medium':
        strategies.push('reduce_frequency_50%');
        strategies.push('change_timing');
        break;
      default:
        strategies.push('maintain_current_strategy');
    }
    
    // Based on relevance factors
    if (relevanceAnalysis.breakdown.temporal < 50) {
      strategies.push('optimize_timing');
    }
    
    if (relevanceAnalysis.breakdown.device < 50) {
      strategies.push('optimize_device_targeting');
    }
    
    if (relevanceAnalysis.breakdown.behavioral < 50) {
      strategies.push('improve_audience_targeting');
    }
    
    return {
      primary: strategies[0] || 'monitor_performance',
      alternatives: strategies.slice(1),
      reasoning: `Fatigue: ${fatigueAnalysis.level}, Relevance: ${relevanceAnalysis.overall}/100`
    };
  }

  async logDecision(decision, fatigueAnalysis, relevanceAnalysis, context) {
    try {
      const logEntry = {
        userId: decision.userId,
        adId: decision.adId,
        timestamp: decision.timestamp,
        decision: decision.serve,
        reason: decision.reason,
        fatigueScore: fatigueAnalysis.score,
        relevanceScore: relevanceAnalysis.overall,
        context,
        processingTime: decision.processingTime,
        confidence: relevanceAnalysis.confidence
      };

      // Store decision history in memory (last 1000 decisions)
      const historyKey = `${decision.userId}_${decision.adId}`;
      let history = this.decisionHistory.get(historyKey) || [];
      history.push(logEntry);
      
      if (history.length > 1000) {
        history = history.slice(-1000);
      }
      
      this.decisionHistory.set(historyKey, history);
      
      // Persist to database
      await this.db.collection('decisions').insertOne(logEntry);
      
    } catch (error) {
      console.error('Error logging decision:', error);
    }
  }

  updatePerformanceMetrics(decision, fatigueAnalysis, relevanceAnalysis) {
    this.performanceMetrics.totalDecisions++;
    
    if (decision.serve) {
      this.performanceMetrics.servedAds++;
    } else {
      this.performanceMetrics.blockedAds++;
    }
    
    // Update rolling averages
    const total = this.performanceMetrics.totalDecisions;
    this.performanceMetrics.averageRelevanceScore = 
      ((this.performanceMetrics.averageRelevanceScore * (total - 1)) + relevanceAnalysis.overall) / total;
    
    this.performanceMetrics.averageFatigueScore = 
      ((this.performanceMetrics.averageFatigueScore * (total - 1)) + fatigueAnalysis.score) / total;
  }

  async getPerformanceReport() {
    const metrics = { ...this.performanceMetrics };
    
    // Add serve rate
    metrics.serveRate = metrics.totalDecisions > 0 ? 
      (metrics.servedAds / metrics.totalDecisions * 100).toFixed(2) + '%' : '0%';
    
    // Get recent performance from database
    const recentDecisions = await this.db.collection('decisions')
      .find({ timestamp: { $gte: moment().subtract(24, 'hours').toISOString() } })
      .toArray();
    
    metrics.last24Hours = {
      decisions: recentDecisions.length,
      served: recentDecisions.filter(d => d.decision).length,
      averageProcessingTime: recentDecisions.reduce((sum, d) => sum + (d.processingTime || 0), 0) / recentDecisions.length
    };
    
    return metrics;
  }

  async optimizeDecisionThresholds() {
    try {
      // Analyze recent performance to adjust decision thresholds
      const recentDecisions = await this.db.collection('decisions')
        .find({ timestamp: { $gte: moment().subtract(7, 'days').toISOString() } })
        .toArray();
      
      if (recentDecisions.length < 100) {
        return { message: 'Insufficient data for optimization' };
      }
      
      // Calculate performance by fatigue/relevance ranges
      const analysis = this.analyzeDecisionPerformance(recentDecisions);
      
      return {
        message: 'Thresholds analyzed',
        recommendations: analysis,
        nextOptimization: moment().add(1, 'week').toISOString()
      };
    } catch (error) {
      console.error('Error optimizing thresholds:', error);
      return { error: error.message };
    }
  }

  analyzeDecisionPerformance(decisions) {
    const ranges = {
      'low_fatigue': decisions.filter(d => d.fatigueScore < 30),
      'medium_fatigue': decisions.filter(d => d.fatigueScore >= 30 && d.fatigueScore < 60),
      'high_fatigue': decisions.filter(d => d.fatigueScore >= 60)
    };
    
    const analysis = {};
    
    Object.entries(ranges).forEach(([range, data]) => {
      if (data.length > 0) {
        analysis[range] = {
          count: data.length,
          serveRate: (data.filter(d => d.decision).length / data.length * 100).toFixed(2) + '%',
          avgRelevance: (data.reduce((sum, d) => sum + d.relevanceScore, 0) / data.length).toFixed(2),
          avgProcessingTime: (data.reduce((sum, d) => sum + (d.processingTime || 0), 0) / data.length).toFixed(2) + 'ms'
        };
      }
    });
    
    return analysis;
  }
}

module.exports = {
  DataCollectionAgent,
  FatigueAnalysisAgent,
  RelevanceAgent,
  DecisionEngineAgent
};

// ==================== MAIN SERVER ====================
// server.js
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { MongoClient } = require('mongodb');
const Redis = require('redis');
const http = require('http');
const socketIo = require('socket.io');
const { RateLimiterMemory } = require('rate-limiter-flexible');

const { DecisionEngineAgent } = require('./agents/DecisionEngineAgent');

class AdFatigueServer {
  constructor() {
    this.app = express();
    this.server = http.createServer(this.app);
    this.io = socketIo(this.server, {
      cors: { origin: "*", methods: ["GET", "POST"] }
    });
    
    this.db = null;
    this.redis = null;
    this.decisionEngine = null;
    
    // Rate limiting
    this.rateLimiter = new RateLimiterMemory({
      keyPrefix: 'adfatigue_api',
      points: 1000, // Number of requests
      duration: 60, // Per 60 seconds
    });
    
    this.setupMiddleware();
    this.setupRoutes();
    this.setupWebSocket();
  }

  async initialize() {
    try {
      // Connect to MongoDB
      const mongoUrl = process.env.MONGODB_URL || 'mongodb://localhost:27017';
      const client = new MongoClient(mongoUrl);
      await client.connect();
      this.db = client.db('adfatigue');
      console.log('Connected to MongoDB');
      
      // Connect to Redis
      this.redis = Redis.createClient({
        url: process.env.REDIS_URL || 'redis://localhost:6379'
      });
      await this.redis.connect();
      console.log('Connected to Redis');
      
      // Initialize Decision Engine
      this.decisionEngine = new DecisionEngineAgent(this.db);
      console.log('Decision Engine initialized');
      
      // Create indexes for better performance
      await this.createDatabaseIndexes();
      
    } catch (error) {
      console.error('Initialization error:', error);
      process.exit(1);
    }
  }

  async createDatabaseIndexes() {
    try {
      await this.db.collection('device_metrics').createIndex({ userId: 1, timestamp: -1 });
      await this.db.collection('ad_exposures').createIndex({ userId: 1, adId: 1 });
      await this.db.collection('decisions').createIndex({ userId: 1, timestamp: -1 });
      await this.db.collection('decisions').createIndex({ adId: 1, timestamp: -1 });
      console.log('Database indexes created');
    } catch (error) {
      console.error('Error creating indexes:', error);
    }
  }

  setupMiddleware() {
    this.app.use(helmet());
    this.app.use(cors());
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));
    
    // Rate limiting middleware
    this.app.use(async (req, res, next) => {
      try {
        await this.rateLimiter.consume(req.ip);
        next();
      } catch (rejRes) {
        res.status(429).json({
          error: 'Too many requests',
          retryAfter: rejRes.msBeforeNext
        });
      }
    });

    // Request logging
    this.app.use((req, res, next) => {
      console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
      next();
    });
  }

  setupRoutes() {
    // Health check
    this.app.get('/health', (req, res) => {
      res.json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        version: '1.0.0'
      });
    });

    // Main ad serving decision endpoint
    this.app.post('/api/ad-decision', async (req, res) => {
      try {
        const { userId, adId, context } = req.body;
        
        if (!userId || !adId) {
          return res.status(400).json({
            error: 'Missing required fields: userId, adId'
          });
        }
        
        const decision = await this.decisionEngine.shouldServeAd(userId, adId, context || {});
        
        // Emit real-time update to connected dashboards
        this.io.emit('decision_made', {
          userId,
          adId,
          decision: decision.serve,
          score: decision.fatigueScore
        });
        
        res.json(decision);
      } catch (error) {
        console.error('Ad decision error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    // Batch ad decisions for multiple ads
    this.app.post('/api/ad-decisions/batch', async (req, res) => {
      try {
        const { userId, adIds, context } = req.body;
        
        if (!userId || !Array.isArray(adIds)) {
          return res.status(400).json({
            error: 'Missing required fields: userId, adIds (array)'
          });
        }
        
        const decisions = await Promise.all(
          adIds.map(adId => 
            this.decisionEngine.shouldServeAd(userId, adId, context || {})
          )
        );
        
        const results = adIds.map((adId, index) => ({
          adId,
          ...decisions[index]
        }));
        
        // Find the best ad to serve
        const eligibleAds = results.filter(r => r.serve);
        const bestAd = eligibleAds.length > 0 ? 
          eligibleAds.reduce((best, current) => 
            current.serveConfidence > best.serveConfidence ? current : best
          ) : null;
        
        res.json({
          results,
          recommendation: bestAd ? {
            adId: bestAd.adId,
            confidence: bestAd.serveConfidence,
            reason: 'highest_confidence'
          } : {
            adId: null,
            reason: 'no_suitable_ads'
          }
        });
      } catch (error) {
        console.error('Batch decision error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    // Get fatigue score for specific user-ad combination
    this.app.get('/api/fatigue/:userId/:adId', async (req, res) => {
      try {
        const { userId, adId } = req.params;
        
        const fatigueAnalysis = await this.decisionEngine.fatigueAgent.calculateFatigueScore(userId, adId);
        res.json(fatigueAnalysis);
      } catch (error) {
        console.error('Fatigue score error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    // Get fatigue prediction
    this.app.get('/api/fatigue/:userId/:adId/predict', async (req, res) => {
      try {
        const { userId, adId } = req.params;
        const hoursAhead = parseInt(req.query.hours) || 24;
        
        const prediction = await this.decisionEngine.fatigueAgent.predictFatigueIncrease(
          userId, adId, hoursAhead
        );
        
        res.json(prediction);
      } catch (error) {
        console.error('Fatigue prediction error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    // Track user interaction with ads
    this.app.post('/api/track', async (req, res) => {
      try {
        const { userId, adId, interaction, deviceData } = req.body;
        
        if (!userId || !adId || !interaction) {
          return res.status(400).json({
            error: 'Missing required fields: userId, adId, interaction'
          });
        }
        
        // Update device usage if provided
        if (deviceData) {
          await this.decisionEngine.dataAgent.collectDeviceUsage(userId, deviceData);
        }
        
        // Track ad interaction
        await this.decisionEngine.dataAgent.trackAdExposure(
          userId, 
          adId, 
          interaction.type || 'view', 
          interaction.metadata || {}
        );
        
        // Cache invalidation for fatigue scores
        if (this.redis) {
          await this.redis.del(`fatigue_${userId}_${adId}`);
        }
        
        // Emit real-time update
        this.io.emit('interaction_tracked', {
          userId,
          adId,
          type: interaction.type,
          timestamp: new Date().toISOString()
        });
        
        res.json({ 
          success: true,
          message: 'Interaction tracked successfully'
        });
      } catch (error) {
        console.error('Track interaction error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    // Register ad metadata
    this.app.post('/api/ads/register', async (req, res) => {
      try {
        const { adId, metadata } = req.body;
        
        if (!adId || !metadata) {
          return res.status(400).json({
            error: 'Missing required fields: adId, metadata'
          });
        }
        
        this.decisionEngine.relevanceAgent.registerAd(adId, metadata);
        
        res.json({
          success: true,
          message: 'Ad registered successfully',
          adId
        });
      } catch (error) {
        console.error('Ad registration error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    // Get user profile
    this.app.get('/api/users/:userId/profile', async (req, res) => {
      try {
        const { userId } = req.params;
        
        const profile = await this.decisionEngine.relevanceAgent.getUserProfile(userId);
        
        if (!profile) {
          return res.status(404).json({
            error: 'User profile not found'
          });
        }
        
        res.json(profile);
      } catch (error) {
        console.error('Get profile error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    // Get performance metrics and analytics
    this.app.get('/api/analytics/performance', async (req, res) => {
      try {
        const report = await this.decisionEngine.getPerformanceReport();
        res.json(report);
      } catch (error) {
        console.error('Performance analytics error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    // Get analytics for specific ad campaign
    this.app.get('/api/analytics/ad/:adId', async (req, res) => {
      try {
        const { adId } = req.params;
        const days = parseInt(req.query.days) || 7;
        
        const analytics = await this.getAdAnalytics(adId, days);
        res.json(analytics);
      } catch (error) {
        console.error('Ad analytics error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    // Optimize decision thresholds
    this.app.post('/api/optimize/thresholds', async (req, res) => {
      try {
        const optimization = await this.decisionEngine.optimizeDecisionThresholds();
        res.json(optimization);
      } catch (error) {
        console.error('Threshold optimization error:', error);
        res.status(500).json({ error: error.message });
      }
    });

    // Admin endpoints
    this.app.get('/api/admin/stats', async (req, res) => {
      try {
        const stats = await this.getSystemStats();
        res.json(stats);
      } catch (error) {
        console.error('Admin stats error:', error);
        res.status(500).json({ error: error.message });
      }
    });
  }

  setupWebSocket() {
    this.io.on('connection', (socket) => {
      console.log('Client connected:', socket.id);
      
      socket.on('subscribe_fatigue', (data) => {
        const { userId, adId } = data;
        socket.join(`fatigue_${userId}_${adId}`);
      });
      
      socket.on('subscribe_analytics', () => {
        socket.join('analytics');
      });
      
      socket.on('disconnect', () => {
        console.log('Client disconnected:', socket.id);
      });
    });
  }

  async getAdAnalytics(adId, days) {
    try {
      const startDate = moment().subtract(days, 'days').toISOString();
      
      const decisions = await this.db.collection('decisions')
        .find({ 
          adId, 
          timestamp: { $gte: startDate } 
        })
        .toArray();
      
      const exposures = await this.db.collection('ad_exposures')
        .find({ adId })
        .toArray();
      
      const totalDecisions = decisions.length;
      const servedCount = decisions.filter(d => d.decision).length;
      const blockedCount = totalDecisions - servedCount;
      
      const avgFatigueScore = decisions.reduce((sum, d) => sum + (d.fatigueScore || 0), 0) / totalDecisions;
      const avgRelevanceScore = decisions.reduce((sum, d) => sum + (d.relevanceScore || 0), 0) / totalDecisions;
      
      // Calculate daily trends
      const dailyTrends = this.calculateDailyTrends(decisions, days);
      
      return {
        adId,
        period: `${days} days`,
        summary: {
          totalDecisions,
          served: servedCount,
          blocked: blockedCount,
          serveRate: ((servedCount / totalDecisions) * 100).toFixed(2) + '%',
          avgFatigueScore: avgFatigueScore.toFixed(2),
          avgRelevanceScore: avgRelevanceScore.toFixed(2)
        },
        trends: dailyTrends,
        topReasons: this.getTopBlockingReasons(decisions.filter(d => !d.decision))
      };
    } catch (error) {
      console.error('Error getting ad analytics:', error);
      throw error;
    }
  }

  calculateDailyTrends(decisions, days) {
    const trends = {};
    
    for (let i = days - 1; i >= 0; i--) {
      const date = moment().subtract(i, 'days').format('YYYY-MM-DD');
      const dayDecisions = decisions.filter(d => 
        moment(d.timestamp).format('YYYY-MM-DD') === date
      );
      
      trends[date] = {
        decisions: dayDecisions.length,
        served: dayDecisions.filter(d => d.decision).length,
        avgFatigue: dayDecisions.length > 0 ? 
          (dayDecisions.reduce((sum, d) => sum + (d.fatigueScore || 0), 0) / dayDecisions.length).toFixed(2) : 0
      };
    }
    
    return trends;
  }

  getTopBlockingReasons(blockedDecisions) {
    const reasons = {};
    
    blockedDecisions.forEach(decision => {
      reasons[decision.reason] = (reasons[decision.reason] || 0) + 1;
    });
    
    return Object.entries(reasons)
      .sort(([,a], [,b]) => b - a)
      .slice(0, 5)
      .map(([reason, count]) => ({ reason, count }));
  }

  async getSystemStats() {
    try {
      const collections = ['device_metrics', 'ad_exposures', 'decisions'];
      const stats = {};
      
      for (const collection of collections) {
        stats[collection] = await this.db.collection(collection).countDocuments();
      }
      
      // Get unique users and ads
      stats.uniqueUsers = await this.db.collection('device_metrics').distinct('userId').then(arr => arr.length);
      stats.uniqueAds = await this.db.collection('ad_exposures').distinct('adId').then(arr => arr.length);
      
      // Performance metrics
      stats.performance = this.decisionEngine.performanceMetrics;
      
      // Memory usage
      const memUsage = process.memoryUsage();
      stats.memory = {
        used: Math.round(memUsage.heapUsed / 1024 / 1024) + ' MB',
        total: Math.round(memUsage.heapTotal / 1024 / 1024) + ' MB'
      };
      
      return stats;
    } catch (error) {
      console.error('Error getting system stats:', error);
      throw error;
    }
  }

  async start(port = process.env.PORT || 3000) {
    await this.initialize();
    
    this.server.listen(port, () => {
      console.log(`
🚀 AdFatigue AI Agent Server running on port ${port}
📊 Dashboard: http://localhost:${port}/health
🔌 WebSocket: ws://localhost:${port}
📝 API Docs available at endpoints
      `);
    });
  }
}

// Start the server
if (require.main === module) {
  const server = new AdFatigueServer();
  server.start().catch(console.error);
}

module.exports = AdFatigueServer;

// ==================== SAMPLE CLIENT USAGE ====================
// examples/client-usage.js
const axios = require('axios');

class AdFatigueClient {
  constructor(baseURL = 'http://localhost:3000') {
    this.baseURL = baseURL;
    this.client = axios.create({ baseURL });
  }

  async shouldServeAd(userId, adId, context) {
    try {
      const response = await this.client.post('/api/ad-decision', {
        userId,
        adId,
        context
      });
      return response.data;
    } catch (error) {
      console.error('Error checking ad decision:', error.message);
      return { serve: false, reason: 'api_error' };
    }
  }

  async trackInteraction(userId, adId, interactionType, metadata = {}) {
    try {
      await this.client.post('/api/track', {
        userId,
        adId,
        interaction: {
          type: interactionType,
          metadata
        }
      });
    } catch (error) {
      console.error('Error tracking interaction:', error.message);
    }
  }

  async registerAd(adId, metadata) {
    try {
      await this.client.post('/api/ads/register', {
        adId,
        metadata
      });
    } catch (error) {
      console.error('Error registering ad:', error.message);
    }
  }

  async getFatigueScore(userId, adId) {
    try {
      const response = await this.client.get(`/api/fatigue/${userId}/${adId}`);
      return response.data;
    } catch (error) {
      console.error('Error getting fatigue score:', error.message);
      return null;
    }
  }
}

// Example usage
async function exampleUsage() {
  const client = new AdFatigueClient();
  
  // Register an ad
  await client.registerAd('ad_12345', {
    category: 'technology',
    targetAgeRange: [18, 45],
    targetDevices: ['mobile', 'desktop'],
    targetTimes: [9, 10, 11, 12, 14, 15, 16, 17, 18, 19, 20],
    keywords: ['smartphone', 'gadgets', 'tech']
  });
  
  // Check if we should serve an ad
  const decision = await client.shouldServeAd('user_123', 'ad_12345', {
    device: 'mobile',
    app: 'social_media',
    timeOfDay: 14
  });
  
  console.log('Ad Decision:', decision);
  
  if (decision.serve) {
    // Serve the ad and track the view
    console.log('✅ Serving ad to user');
    await client.trackInteraction('user_123', 'ad_12345', 'view');
    
    // Simulate user clicking the ad
    setTimeout(async () => {
      await client.trackInteraction('user_123', 'ad_12345', 'click', {
        duration: 5000
      });
      console.log('📊 User clicked the ad');
    }, 2000);
  } else {
    console.log('❌ Not serving ad:', decision.reason);
  }
  
  // Get fatigue score
  const fatigueScore = await client.getFatigueScore('user_123', 'ad_12345');
  console.log('Fatigue Analysis:', fatigueScore);
}

// Uncomment to run example
// exampleUsage().catch(console.error);

module.exports = AdFatigueClient;