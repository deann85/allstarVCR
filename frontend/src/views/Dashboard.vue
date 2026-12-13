<script setup>
import StatusBar from '../components/StatusBar.vue';
import QuickConnect from '../components/QuickConnect.vue';
import ConnectedNodes from '../components/ConnectedNodes.vue';
import FavoritesGrid from '../components/FavoritesGrid.vue';
import RecorderCard from '../components/RecorderCard.vue';
import RecordingNodes from '../components/RecordingNodes.vue';
import WeatherCard from '../components/WeatherCard.vue';
import DigitalVoiceCard from '../components/DigitalVoiceCard.vue';
</script>

<template>
  <div class="space-y-4">
    <StatusBar />
    <RecordingNodes />
    <div class="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
      <div class="min-w-0 space-y-4">
        <QuickConnect />
        <ConnectedNodes />
      </div>
      <div class="space-y-4">
        <RecorderCard />
        <DigitalVoiceCard />
        <WeatherCard />
      </div>
    </div>
    <FavoritesGrid />
  </div>
</template>
