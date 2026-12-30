import About from "@/components/About";
import Projects from "@/components/Projects";
import Contact from "@/components/Contact";
import Skills from "@/components/Skills";
import Experience from "@/components/Experience";
import VoiceAgent from "@/components/VoiceAgent";

export default function Home() {
  return (
    <main className="bg-black text-white">
      <VoiceAgent />
      <About />
      <Skills />
      <Experience />
      <Projects />
      <Contact />
    </main>
  );
}